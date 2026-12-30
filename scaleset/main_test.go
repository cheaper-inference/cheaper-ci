package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/actions/scaleset"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestPrivateGuard(t *testing.T) {
	for _, tc := range []struct {
		body string
		ok   bool
	}{
		{`{"full_name":"OWNER/Repo","private":true}`, true},
		{`{"full_name":"owner/repo","private":false}`, false},
		{`{"full_name":"other/repo","private":true}`, false},
		{`{"full_name":"owner/repo"}`, false},
		{"bad JSON", false},
	} {
		client := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
			if r.Method != "GET" || r.URL.String() != "https://api.github.com/repos/owner/repo" || r.Header.Get("Authorization") != "Bearer fixture" {
				t.Fatal("incorrect repository verification request")
			}
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
		})}
		err := verifyPrivate(t.Context(), client, "owner/repo", "fixture")
		if (err == nil) != tc.ok {
			t.Fatalf("incorrect decision for %s", tc.body)
		}
	}
}

func TestArgumentAndCredentialBoundaries(t *testing.T) {
	t.Setenv("CHEAPER_CI_POOL_CONFIG", filepath.Join(t.TempDir(), "operator.json"))
	t.Setenv("CHEAPER_CI_TOKEN", "admin-secret")
	t.Setenv("GITHUB_TOKEN", "other-secret")
	t.Setenv("GH_TOKEN", "third-secret")
	t.Setenv("NODE_OPTIONS", "--require=unwanted")
	t.Setenv("MODAL_TOKEN_ID", "modal-id")
	t.Setenv("MODAL_TOKEN_SECRET", "modal-secret")
	for _, repo := range []string{"org", "org/..", "ENTERPRISES/test", "org/repo/other", "org/repo?x=y"} {
		if _, err := parseOptions([]string{"--repo", repo, "--trust-private", "--", "/bin/sh"}); err == nil {
			t.Fatalf("accepted %s", repo)
		}
	}
	if _, err := parseOptions([]string{"--repo", "org/sample", "--", "/bin/sh"}); err == nil {
		t.Fatal("missing trust flag accepted")
	}
	b, err := parseOptions([]string{"--repo", "org/sample", "--max", "3", "--trust-private", "--", "/bin/sh", "script"})
	if err != nil {
		t.Fatal(err)
	}
	cmd := b.command(t.Context(), "pool-worker", 1, "runner", "fake-config")
	if !slices.Equal(cmd.Args, []string{"/bin/sh", "script", "pool-worker"}) {
		t.Fatal("unexpected worker arguments")
	}
	for _, v := range cmd.Env {
		key, _, _ := strings.Cut(v, "=")
		if !slices.Contains([]string{"PATH", "HOME", "CHEAPER_CI_POOL_CONFIG", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"}, key) {
			t.Fatal("unsafe environment key", key)
		}
	}
	if !slices.Contains(cmd.Env, "MODAL_TOKEN_SECRET=modal-secret") {
		t.Fatal("missing modal credential for trusted backend")
	}
	var in input
	if json.NewDecoder(cmd.Stdin).Decode(&in) != nil || in != (input{"org/sample", 1, 3, "runner", "fake-config"}) {
		t.Fatal("worker input mismatch")
	}
}

func fakeBackend(t *testing.T, capacity string) backend {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CHEAPER_CI_TOKEN", "dummy-token")
	write(t, filepath.Join(home, "capacity"), capacity)
	script := filepath.Join(home, "helper.sh")
	write(t, script, `#!/bin/sh
set -eu
test -z "${CHEAPER_CI_TOKEN+x}"
read -r payload
case "$1" in
pool-capacity)
  cat "$HOME/capacity" ;;
pool-worker)
  case "$payload" in
    *'"jitConfig":"test-only"'*) touch "$HOME/ready" ;;
    *) exit 1 ;;
  esac
  exec sleep 15 ;;
*) exit 1 ;;
esac
`)
	return backend{repo: "owner/repo", limit: 2, program: "/bin/sh", args: []string{script}}
}
func write(t *testing.T, path, s string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(s), 0600); err != nil {
		t.Fatal(err)
	}
}

type fakeAPI struct {
	existing, closed, deleted bool
	acquired                  []int64
	acks                      []int
	jits, polls               int
	removed                   atomic.Int32
	cancel                    context.CancelFunc
}

func (f *fakeAPI) GetRunnerScaleSet(context.Context, int, string) (*scaleset.RunnerScaleSet, error) {
	if f.existing {
		return &scaleset.RunnerScaleSet{ID: 99}, nil
	}
	return nil, nil
}
func (f *fakeAPI) CreateRunnerScaleSet(_ context.Context, s *scaleset.RunnerScaleSet) (*scaleset.RunnerScaleSet, error) {
	if len(s.Labels) != 1 || s.Labels[0].Name != "cheaper-ci" || s.Name != "cheaper-ci" || s.RunnerGroupID != 1 {
		return nil, errors.New("wrong scale set")
	}
	s.ID = 77
	return s, nil
}
func (f *fakeAPI) DeleteRunnerScaleSet(_ context.Context, id int) error {
	if id != 77 {
		return errors.New("wrong deletion")
	}
	f.deleted = true
	return nil
}
func (f *fakeAPI) GetRunnerScaleSetByID(_ context.Context, id int) (*scaleset.RunnerScaleSet, error) {
	return &scaleset.RunnerScaleSet{ID: id, Statistics: &scaleset.RunnerScaleSetStatistic{}}, nil
}
func (f *fakeAPI) GenerateJitRunnerConfig(_ context.Context, s *scaleset.RunnerScaleSetJitRunnerSetting, id int) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
	f.jits++
	return &scaleset.RunnerScaleSetJitRunnerConfig{Runner: &scaleset.RunnerReference{ID: f.jits, RunnerScaleSetID: id, Name: s.Name}, EncodedJITConfig: "test-only"}, nil
}
func (f *fakeAPI) RemoveRunner(ctx context.Context, _ int64) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	f.removed.Add(1)
	return scaleset.RunnerNotFoundError
}
func (f *fakeAPI) AcquireJobs(_ context.Context, ids []int64) ([]int64, error) {
	f.acquired = append(f.acquired, ids...)
	return ids, nil
}
func (f *fakeAPI) DeleteMessage(_ context.Context, id int) error {
	f.acks = append(f.acks, id)
	return nil
}
func (f *fakeAPI) Session() scaleset.RunnerScaleSetSession {
	return scaleset.RunnerScaleSetSession{SessionID: [16]byte{1}, Statistics: &scaleset.RunnerScaleSetStatistic{}}
}
func (f *fakeAPI) Close(context.Context) error                   { f.closed = true; return nil }
func (f *fakeAPI) connect(context.Context, int) (session, error) { return f, nil }
func available(id int64) *scaleset.JobAvailable {
	return &scaleset.JobAvailable{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: id, OwnerName: "owner", RepositoryName: "repo"}}
}
func (f *fakeAPI) GetMessage(_ context.Context, last, max int) (*scaleset.RunnerScaleSetMessage, error) {
	if last != f.polls || max != 2 {
		return nil, errors.New("unexpected message ID or capacity")
	}
	f.polls++
	switch f.polls {
	case 1:
		return &scaleset.RunnerScaleSetMessage{MessageID: 1, JobAvailableMessages: []*scaleset.JobAvailable{available(1), available(1), available(2), available(3)}}, nil
	case 2, 3:
		if f.jits != f.polls-2 {
			return nil, errors.New("launch not driven by demand")
		}
		return &scaleset.RunnerScaleSetMessage{MessageID: f.polls, Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}}, nil
	default:
		for i := 0; i < 200; i++ {
			if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), "ready")); err == nil {
				f.cancel()
				return nil, context.Canceled
			}
			time.Sleep(10 * time.Millisecond)
		}
		return nil, errors.New("worker did not receive JIT config")
	}
}

func allowed(context.Context) error { return nil }

func TestOfficialListenerDemandAndShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	f := &fakeAPI{cancel: cancel}
	b := fakeBackend(t, `{"available":8}`)
	if err := serve(ctx, f, f.connect, allowed, b); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(f.acquired, []int64{1, 2}) || !slices.Equal(f.acks, []int{1, 2, 3}) || f.jits != 1 ||
		f.removed.Load() != 1 || !f.closed || !f.deleted {
		t.Fatal("unexpected acquisitions, acknowledgments or cleanup")
	}
}

func TestCapacityFailsClosed(t *testing.T) {
	for _, result := range []string{`{"available":0}`, `{"available":-1}`, `{"available":1.5}`, `{}`, "invalid"} {
		b := fakeBackend(t, result)
		f := &fakeAPI{}
		capacity := -1
		c := newController(b, f, 77, f, func(n int) { capacity = n }, allowed)
		msg := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 4}, JobAvailableMessages: []*scaleset.JobAvailable{available(1)}}
		if err := c.Scale(t.Context(), msg); err != nil {
			t.Fatal(err)
		}
		if err := c.shutdown(); err != nil {
			t.Fatal(err)
		}
		if capacity != 0 || len(f.acquired) != 0 || f.jits != 0 {
			t.Fatal("acquisition or launch without capacity")
		}
	}
}

func TestNoTakeoverOrUnverifiedAdmission(t *testing.T) {
	f := &fakeAPI{existing: true}
	b := fakeBackend(t, `{"available":2}`)
	if err := serve(t.Context(), f, f.connect, allowed, b); err == nil || f.deleted {
		t.Fatal("existing set touched")
	}
	c := newController(b, f, 77, f, func(int) {}, func(context.Context) error { return errors.New("private check failed") })
	msg := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}, JobAvailableMessages: []*scaleset.JobAvailable{available(1)}}
	if err := c.Scale(t.Context(), msg); err == nil || len(f.acquired) != 0 || f.jits > 0 {
		t.Fatal("failed private check ignored")
	}
}

func TestFailedWorkersBackOffAndStopWithoutLeakingCredentials(t *testing.T) {
	b := fakeBackend(t, `{"available":1}`)
	t.Setenv("MODAL_TOKEN_SECRET", "modal-test-secret")
	write(t, b.args[0], `#!/bin/sh
read -r payload
if [ "$1" = pool-capacity ]; then
  echo '{"available":1}'
  exit 0
fi
echo "$payload"
echo "$MODAL_TOKEN_SECRET" >&2
exit 3
`)
	f := &fakeAPI{}
	c := newController(b, f, 77, f, func(int) {}, allowed)
	msg := &scaleset.RunnerScaleSetMessage{Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1}}
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	origOut, origErr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = writer, writer
	defer func() { os.Stdout, os.Stderr = origOut, origErr; reader.Close(); writer.Close() }()
	for attempt := 1; attempt <= 3; attempt++ {
		if err := c.Scale(t.Context(), msg); err != nil {
			t.Fatal(err)
		}
		c.wg.Wait()
		if f.jits != attempt || f.removed.Load() != int32(attempt) {
			t.Fatal("worker not cleaned up")
		}
		err := c.Scale(t.Context(), msg)
		if (attempt == 3) != errors.Is(err, errUnhealthy) || f.jits != attempt {
			t.Fatal("worker failure did not block repeat provisioning")
		}
		c.retryAt = time.Time{}
	}
	if !errors.Is(c.Scale(t.Context(), msg), errUnhealthy) || f.jits != 3 {
		t.Fatal("failure limit did not latch")
	}
	writer.Close()
	log, err := io.ReadAll(reader)
	if err != nil || !strings.Contains(string(log), "Worker process failed") {
		t.Fatal("missing failure diagnostic")
	}
	for _, s := range []string{"modal-test-secret", "dummy-token", "test-only", "jitConfig"} {
		if strings.Contains(string(log), s) {
			t.Fatal("sensitive backend output copied to logs")
		}
	}
}

func TestNodeBackendCapacityOffline(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("Node backend requires non-root account")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("install Node to exercise the optional cross-language test")
	}
	if _, err := os.Stat("../node_modules/yaml"); err != nil {
		t.Skip("install JS dependencies for the optional cross-language test")
	}
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	if arch == "" || (runtime.GOOS != "linux" && runtime.GOOS != "darwin") {
		t.Skip("unsupported runner host")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	config := filepath.Join(home, "pool.json")
	t.Setenv("CHEAPER_CI_POOL_CONFIG", config)
	write(t, config, `{"repo":"owner/repo","platform":"`+runtime.GOOS+"-"+arch+`","localSlots":1,"cloudSlots":0}`)
	b := backend{repo: "owner/repo", limit: 1, program: node, args: []string{"../bin/cheaper-ci.js"}}
	n, err := b.capacity(t.Context(), 0)
	if err != nil || n < 0 || n > 1 {
		t.Fatalf("unexpected JS backend capacity %d: %v", n, err)
	}
	write(t, filepath.Join(home, ".cheaper-ci", "PAUSE"), "paused")
	n, err = b.capacity(t.Context(), 0)
	if err != nil || n != 0 {
		t.Fatal("pause did not reach JS backend")
	}
}

func TestSessionOpenFailureRemovesOnlyOwnedSet(t *testing.T) {
	f := &fakeAPI{}
	denied := func(context.Context, int) (session, error) {
		return nil, errors.New("mock SDK response with admin-secret")
	}
	err := serve(t.Context(), f, denied, allowed, fakeBackend(t, `{"available":1}`))
	if err == nil || strings.Contains(err.Error(), "admin-secret") || !f.deleted || f.closed || f.jits != 0 {
		t.Fatal("session error exposed SDK data or left resources behind")
	}
}

func TestExistingAssignmentsTakePrecedenceOverOffers(t *testing.T) {
	f := &fakeAPI{}
	b := fakeBackend(t, `{"available":2}`)
	c := newController(b, f, 77, f, func(int) {}, allowed)
	defer c.shutdown()
	msg := &scaleset.RunnerScaleSetMessage{
		Statistics:           &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1},
		JobAvailableMessages: []*scaleset.JobAvailable{available(3), available(4)},
	}
	if err := c.Scale(t.Context(), msg); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(f.acquired, []int64{3}) || f.jits != 1 {
		t.Fatal("queued jobs and fresh offers double-counted free slots")
	}
}

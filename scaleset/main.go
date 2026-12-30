// Command cheaper-ci-scaleset runs a repository-scoped GitHub Actions scale set.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

const label = "cheaper-ci"
const usage = "cheaper-ci-scaleset --repo OWNER/REPO --max 6 --trust-private -- node bin/cheaper-ci.js"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Println(usage)
			return
		}
		// Only local, fixed diagnostics reach stderr. SDK and subprocess errors can contain credentials.
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

var repoPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$`)

func parseOptions(args []string) (backend, error) {
	f := flag.NewFlagSet("cheaper-ci-scaleset", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	repo := f.String("repo", os.Getenv("CHEAPER_CI_REPO"), "private OWNER/REPO")
	maximum := f.Int("max", 6, "hard worker limit")
	trust := f.Bool("trust-private", false, "trust all jobs targeting this private repository's pool")
	if err := f.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return backend{}, flag.ErrHelp
		}
		return backend{}, errors.New(usage)
	}
	owner, name, _ := strings.Cut(*repo, "/")
	// The SDK interprets /enterprises/NAME as an enterprise instead of a repository.
	if !repoPattern.MatchString(*repo) || strings.EqualFold(owner, "enterprises") || name == "." || name == ".." ||
		!*trust || *maximum < 1 || *maximum > 64 || f.NArg() == 0 {
		return backend{}, errors.New(usage)
	}
	program, err := exec.LookPath(f.Arg(0))
	if err != nil {
		return backend{}, errors.New("cannot find trusted worker executable")
	}
	if !filepath.IsAbs(os.Getenv("CHEAPER_CI_POOL_CONFIG")) {
		return backend{}, errors.New("set CHEAPER_CI_POOL_CONFIG to an absolute path")
	}
	return backend{repo: *repo, limit: *maximum, program: program, args: f.Args()[1:]}, nil
}

func verifyPrivate(ctx context.Context, client *http.Client, repo, token string) error {
	denied := errors.New("cannot verify the named private GitHub repository, check access and repository visibility")
	req, err := http.NewRequestWithContext(ctx, "GET", "https://api.github.com/repos/"+repo, nil)
	if err != nil {
		return denied
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	res, err := client.Do(req)
	if err != nil {
		return denied
	}
	defer res.Body.Close()
	var info struct {
		Name    string `json:"full_name"`
		Private bool   `json:"private"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 2<<20)).Decode(&info) != nil ||
		!info.Private || !strings.EqualFold(repo, info.Name) {
		return denied
	}
	return nil
}

func randomName() string {
	var id [10]byte
	rand.Read(id[:])
	return "cci-" + hex.EncodeToString(id[:])
}

func run(ctx context.Context, args []string) error {
	b, err := parseOptions(args)
	if err != nil {
		return err
	}
	if os.Geteuid() == 0 {
		return errors.New("use a dedicated non-root account")
	}
	token := os.Getenv("CHEAPER_CI_TOKEN")
	os.Unsetenv("CHEAPER_CI_TOKEN")
	if strings.TrimSpace(token) == "" {
		return errors.New("set CHEAPER_CI_TOKEN for this repository")
	}
	httpClient := &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	verify := func(ctx context.Context) error { return verifyPrivate(ctx, httpClient, b.repo, token) }
	if err := verify(ctx); err != nil {
		return err
	}
	if _, err := b.capacity(ctx, 0); err != nil {
		return err
	}
	info := scaleset.SystemInfo{System: "cheaper-ci", Subsystem: "listener", Version: "0.4.0", CommitSHA: "NA"}
	client, err := scaleset.NewClientWithPersonalAccessToken(scaleset.NewClientWithPersonalAccessTokenConfig{
		GitHubConfigURL: "https://github.com/" + b.repo, PersonalAccessToken: token, SystemInfo: info,
	})
	if err != nil {
		return errors.New("could not initialize GitHub scale set client")
	}
	return serve(ctx, client, func(ctx context.Context, id int) (session, error) {
		info.ScaleSetID = id
		client.SetSystemInfo(info)
		return client.MessageSessionClient(ctx, id, randomName())
	}, verify, b)
}

type service interface {
	runners
	GetRunnerScaleSet(context.Context, int, string) (*scaleset.RunnerScaleSet, error)
	CreateRunnerScaleSet(context.Context, *scaleset.RunnerScaleSet) (*scaleset.RunnerScaleSet, error)
	DeleteRunnerScaleSet(context.Context, int) error
}

type session interface {
	listener.Client
	Close(context.Context) error
}

type connect func(context.Context, int) (session, error)

func serve(ctx context.Context, client service, open connect, verify func(context.Context) error, b backend) (result error) {
	const group = 1
	existing, err := client.GetRunnerScaleSet(ctx, group, label)
	if err != nil {
		return errors.New("cannot inspect repository scale sets, check runner administration access")
	}
	if existing != nil {
		return errors.New("the cheaper-ci scale set already exists, check for another controller or stale resources")
	}
	set, err := client.CreateRunnerScaleSet(ctx, &scaleset.RunnerScaleSet{
		Name: label, RunnerGroupID: group, Labels: []scaleset.Label{{Name: label}},
		RunnerSetting: scaleset.RunnerSetting{DisableUpdate: true},
	})
	if err != nil || set == nil || set.ID <= 0 || set.Name != label {
		return errors.New("could not confirm creation of the repository scale set, inspect Actions runner settings")
	}
	// Delete only the resources created by this invocation, using fresh cleanup deadlines.
	defer func() {
		c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := client.DeleteRunnerScaleSet(c, set.ID); !gone(err) {
			result = errors.Join(result, errors.New("could not delete the scale set, inspect Actions runner settings"))
		}
	}()
	s, err := open(ctx, set.ID)
	if err != nil {
		return errors.New("could not open the GitHub scale set session")
	}
	defer func() {
		c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := s.Close(c); !gone(err) {
			result = errors.Join(result, errors.New("could not close the GitHub scale set session"))
		}
	}()
	l, err := listener.New(s, listener.Config{ScaleSetID: set.ID, MaxRunners: 0})
	if err != nil {
		return errors.New("could not initialize the GitHub listener")
	}
	controller := newController(b, client, set.ID, s, l.SetMaxRunners, verify)
	defer func() { result = errors.Join(result, controller.shutdown()) }()
	fmt.Fprintln(os.Stderr, "Listening for private repository jobs on cheaper-ci.")
	if err := l.Run(ctx, controller); err != nil && ctx.Err() == nil {
		if errors.Is(err, errUnhealthy) {
			return errUnhealthy
		}
		return errors.New("GitHub scale set listener stopped, check repository access and the worker backend")
	}
	return nil
}

func gone(err error) bool {
	return err == nil || errors.Is(err, scaleset.NotFoundError) || errors.Is(err, scaleset.RunnerNotFoundError)
}

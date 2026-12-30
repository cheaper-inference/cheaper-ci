package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/actions/scaleset"
)

type runners interface {
	GetRunnerScaleSetByID(context.Context, int) (*scaleset.RunnerScaleSet, error)
	GenerateJitRunnerConfig(context.Context, *scaleset.RunnerScaleSetJitRunnerSetting, int) (*scaleset.RunnerScaleSetJitRunnerConfig, error)
	RemoveRunner(context.Context, int64) error
}

type jobs interface {
	AcquireJobs(context.Context, []int64) ([]int64, error)
}

var errUnhealthy = errors.New("worker startup repeatedly failed or cleanup was unconfirmed, check backend and runner settings before restarting")

type worker struct {
	cancel context.CancelFunc
	since  time.Time
	busy   bool
}

type controller struct {
	backend backend
	api     runners
	setID   int
	queue   jobs
	setMax  func(int)
	verify  func(context.Context) error
	desired int

	mu            sync.Mutex
	active        map[string]*worker
	cleanupFailed bool
	failures      int
	retryAt       time.Time
	wg            sync.WaitGroup
}

func newController(b backend, api runners, id int, queue jobs, setMax func(int), verify func(context.Context) error) *controller {
	return &controller{backend: b, api: api, setID: id, queue: queue, setMax: setMax, verify: verify, active: make(map[string]*worker)}
}

// Scale is called serially by the GitHub listener, once per response, including
// empty long polls. Never create runners by counting individual job messages.
func (c *controller) Scale(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if msg == nil {
		msg = &scaleset.RunnerScaleSetMessage{}
		// The previous count may be stale after a child exited or a job was cancelled.
		if c.count() > 0 || c.desired > 0 {
			set, err := c.api.GetRunnerScaleSetByID(ctx, c.setID)
			if err != nil || set == nil || set.ID != c.setID {
				c.setMax(0)
				return nil
			}
			msg.Statistics = set.Statistics
		}
	}
	c.observe(msg)
	if c.blocked() {
		active := c.count()
		c.setMax(active)
		if active == 0 && c.unhealthy() {
			return errUnhealthy
		}
		return nil
	}
	active := c.count()
	available, err := c.backend.capacity(ctx, active)
	if err != nil {
		c.setMax(active)
		fmt.Fprintln(os.Stderr, "Worker capacity unavailable. Pausing admissions.")
		return nil
	}
	c.setMax(active + available)
	if available == 0 {
		return nil
	}
	if len(msg.JobAvailableMessages) == 0 && (msg.Statistics == nil || c.desired <= active) {
		return nil
	}
	if err := c.verify(ctx); err != nil {
		return err
	}

	// Reserve slots for outstanding assignments before accepting additional work.
	// A single message may include both new offers and jobs already assigned.
	acquirable := available - max(0, c.desired-active)
	var ids []int64
	seen := map[int64]bool{}
	for _, job := range msg.JobAvailableMessages {
		if len(ids) >= acquirable {
			break
		}
		if job == nil || job.RunnerRequestID <= 0 || seen[job.RunnerRequestID] {
			continue
		}
		if job.OwnerName != "" && job.RepositoryName != "" && !strings.EqualFold(job.OwnerName+"/"+job.RepositoryName, c.backend.repo) && !strings.EqualFold(job.RepositoryName, c.backend.repo) {
			return errors.New("unexpected repository in job notification")
		}
		seen[job.RunnerRequestID] = true
		ids = append(ids, job.RunnerRequestID)
	}
	if len(ids) > 0 {
		if _, err := c.queue.AcquireJobs(ctx, ids); err != nil {
			return errors.New("job acquisition failed")
		}
	}
	if msg.Statistics == nil {
		return nil
	}
	// Count an accepted worker immediately, even before GitHub sees it online.
	needed := min(available, c.desired-max(active, msg.Statistics.TotalRunningJobs))
	for i := 0; i < needed; i++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if i > 0 {
			slots, err := c.backend.capacity(ctx, c.count())
			if err != nil || slots < 1 {
				c.setMax(c.count())
				break
			}
		}
		if c.blocked() {
			c.setMax(c.count())
			break
		}
		if err := c.launch(ctx); err != nil {
			c.failed()
			c.setMax(c.count())
			fmt.Fprintln(os.Stderr, "Runner startup failed. Waiting for fresh demand.")
			break
		}
	}
	return nil
}

// A failing backend must not turn queued jobs into unbounded paid retries.
// Drain active workers before returning the circuit-breaker error.
func (c *controller) failed() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.failures++
	c.retryAt = time.Now().Add(time.Duration(5<<min(c.failures-1, 2)) * time.Second)
}

func (c *controller) unhealthy() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cleanupFailed || c.failures >= 3
}

func (c *controller) blocked() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cleanupFailed || c.failures >= 3 || time.Now().Before(c.retryAt)
}

func (c *controller) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.active)
}

func (c *controller) observe(msg *scaleset.RunnerScaleSetMessage) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, started := range msg.JobStartedMessages {
		if started != nil {
			if w := c.active[started.RunnerName]; w != nil {
				w.busy = true
			}
		}
	}
	for _, completed := range msg.JobCompletedMessages {
		if completed != nil {
			if w := c.active[completed.RunnerName]; w != nil {
				w.busy = false
			}
		}
	}
	if msg.Statistics == nil {
		return
	}
	c.desired = max(0, msg.Statistics.TotalAssignedJobs)
	// A cancelled assignment may have no runner name. Reap only when fresh
	// statistics confirm there is no running or outstanding work in this set.
	if c.desired == 0 && msg.Statistics.TotalRunningJobs == 0 {
		for _, w := range c.active {
			if !w.busy && time.Since(w.since) > 3*time.Minute {
				w.cancel()
			}
		}
	}
}

func (c *controller) launch(ctx context.Context) error {
	name := randomName()
	jit, err := c.api.GenerateJitRunnerConfig(ctx, &scaleset.RunnerScaleSetJitRunnerSetting{Name: name, WorkFolder: "_work"}, c.setID)
	if err != nil || jit == nil || jit.Runner == nil || jit.Runner.ID <= 0 || jit.Runner.Name != name ||
		(jit.Runner.RunnerScaleSetID != 0 && jit.Runner.RunnerScaleSetID != c.setID) {
		return errors.New("unexpected JIT registration")
	}
	id := int64(jit.Runner.ID)
	if jit.EncodedJITConfig == "" {
		c.remove(id)
		return errors.New("empty JIT configuration")
	}
	workerCtx, cancel := context.WithCancel(ctx)
	cmd := c.backend.command(workerCtx, "pool-worker", c.count(), name, jit.EncodedJITConfig)
	if err := cmd.Start(); err != nil {
		cancel()
		c.remove(id)
		return errors.New("cannot start worker backend")
	}
	c.mu.Lock()
	c.active[name] = &worker{cancel: cancel, since: time.Now()}
	c.mu.Unlock()
	fmt.Fprintln(os.Stderr, "Started single-use worker", name)
	c.wg.Add(1)
	go func() {
		defer c.wg.Done()
		defer cancel()
		err := cmd.Wait()
		if workerCtx.Err() == nil {
			if err != nil {
				c.failed()
				fmt.Fprintln(os.Stderr, "Worker process failed", name)
			} else {
				c.mu.Lock()
				if c.failures < 3 {
					c.failures = 0
					c.retryAt = time.Time{}
				}
				c.mu.Unlock()
			}
		}
		c.mu.Lock()
		delete(c.active, name)
		c.mu.Unlock()
		c.remove(id)
	}()
	return nil
}

func (c *controller) remove(id int64) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := c.api.RemoveRunner(ctx, id); !gone(err) {
		c.mu.Lock()
		c.cleanupFailed = true
		c.mu.Unlock()
		fmt.Fprintln(os.Stderr, "Check cleanup for runner ID", id)
	}
}

func (c *controller) shutdown() error {
	c.mu.Lock()
	for _, w := range c.active {
		w.cancel()
	}
	c.mu.Unlock()
	c.wg.Wait()
	if c.cleanupFailed {
		return errors.New("one or more runner removals were unconfirmed")
	}
	return nil
}

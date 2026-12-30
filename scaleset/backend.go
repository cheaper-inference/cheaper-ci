package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// The two backend commands receive one newline-terminated JSON object on stdin.
// They must never get the GitHub administrator credential or its environment.
type backend struct {
	repo, program string
	args          []string
	limit         int
}

type input struct {
	Repo   string `json:"repo"`
	Active int    `json:"active"`
	Max    int    `json:"max"`
	Name   string `json:"name,omitempty"`
	JIT    string `json:"jitConfig,omitempty"`
}

func (b backend) command(ctx context.Context, action string, active int, name, jit string) *exec.Cmd {
	args := append([]string(nil), b.args...)
	cmd := exec.CommandContext(ctx, b.program, append(args, action)...)
	cmd.Env = []string{}
	for _, key := range []string{"HOME", "PATH", "CHEAPER_CI_POOL_CONFIG", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	data, _ := json.Marshal(input{Repo: b.repo, Active: active, Max: b.limit, Name: name, JIT: jit})
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	// Give the trusted supervisor time to tear down a local worker or remote sandbox.
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 30 * time.Second
	return cmd
}

func (b backend) capacity(ctx context.Context, active int) (int, error) {
	if active >= b.limit {
		return 0, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := b.command(ctx, "pool-capacity", active, "", "")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.WaitDelay = time.Second
	var status struct {
		Available *int `json:"available"`
	}
	if cmd.Run() != nil || json.Unmarshal(out.Bytes(), &status) != nil || status.Available == nil || *status.Available < 0 {
		return 0, errors.New("invalid pool-capacity result, check the backend and CHEAPER_CI_POOL_CONFIG")
	}
	return min(*status.Available, b.limit-active), nil
}

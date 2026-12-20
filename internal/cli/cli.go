// Package cli runs a preconfigured exec.Cmd in its own process group.
package cli

import (
	"context"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
)

type pipeDrain struct {
	r *os.File
	w io.Writer
}

// incompleteError preserves the command error while marking a drain timeout.
type incompleteError struct {
	err error
}

func (e *incompleteError) Error() string {
	if e.err == nil {
		return exec.ErrWaitDelay.Error()
	}
	return e.err.Error()
}

func (e *incompleteError) Unwrap() error { return e.err }

func (e *incompleteError) Is(target error) bool {
	return target == exec.ErrWaitDelay
}

func captureOutput(w io.Writer) (io.Writer, *pipeDrain, *os.File, error) {
	if w == nil {
		return nil, nil, nil, nil
	}
	if _, ok := w.(*os.File); ok {
		return w, nil, nil, nil
	}
	r, pw, err := os.Pipe()
	if err != nil {
		return nil, nil, nil, err
	}
	return pw, &pipeDrain{r: r, w: w}, pw, nil
}

func closeFiles(files []*os.File) {
	for _, f := range files {
		_ = f.Close()
	}
}

func closeDrains(drains []*pipeDrain) {
	for _, d := range drains {
		_ = d.r.Close()
	}
}

// Run starts and synchronously waits for cmd, which must come from
// exec.CommandContext. Output pipes are captured and drained with WaitDelay
// even after the leader exits. Incomplete drains report exec.ErrWaitDelay via
// errors.Is while preserving any exit error; cancellation wins over success.
func Run(ctx context.Context, cmd *exec.Cmd) error {
	configureProcessGroup(cmd)

	var drains []*pipeDrain
	var parents []*os.File
	w, d, pw, err := captureOutput(cmd.Stdout)
	if err != nil {
		return err
	}
	cmd.Stdout = w
	if d != nil {
		drains = append(drains, d)
		parents = append(parents, pw)
	}
	w, d, pw, err = captureOutput(cmd.Stderr)
	if err != nil {
		closeFiles(parents)
		closeDrains(drains)
		return err
	}
	cmd.Stderr = w
	if d != nil {
		drains = append(drains, d)
		parents = append(parents, pw)
	}

	if err := cmd.Start(); err != nil {
		closeFiles(parents)
		closeDrains(drains)
		return err
	}
	closeFiles(parents)

	var wg sync.WaitGroup
	drainErrs := make(chan error, len(drains))
	for _, d := range drains {
		wg.Add(1)
		go func(d *pipeDrain) {
			defer wg.Done()
			_, err := io.Copy(d.w, d.r)
			_ = d.r.Close()
			drainErrs <- err
		}(d)
	}
	drainsDone := make(chan struct{})
	if len(drains) == 0 {
		close(drainsDone)
	} else {
		go func() {
			wg.Wait()
			close(drainsDone)
		}()
	}

	wait := make(chan error, 1)
	go func() {
		wait <- cmd.Wait()
	}()

	var procErr error
	canceled := false
	select {
	case procErr = <-wait:
	case <-ctx.Done():
		canceled = true
		_ = killProcessGroup(cmd)
		procErr = <-wait
	}
	if ctx.Err() != nil && !canceled {
		canceled = true
		_ = killProcessGroup(cmd)
	}

	drained := len(drains) == 0
	timedOut := false
	if !drained {
		ctxDone := ctx.Done()
		if canceled {
			ctxDone = nil
		}
		var timerC <-chan time.Time
		if cmd.WaitDelay > 0 {
			timer := time.NewTimer(cmd.WaitDelay)
			defer timer.Stop()
			timerC = timer.C
		}
		for !drained && !timedOut {
			select {
			case <-drainsDone:
				drained = true
			case <-ctxDone:
				canceled = true
				ctxDone = nil
				_ = killProcessGroup(cmd)
			case <-timerC:
				timedOut = true
				timerC = nil
				_ = killProcessGroup(cmd)
				closeDrains(drains)
				<-drainsDone
			}
		}
	}

	var drainErr error
	for i := 0; i < len(drains); i++ {
		if err := <-drainErrs; err != nil && drainErr == nil {
			drainErr = err
		}
	}

	if !canceled && ctx.Err() != nil {
		canceled = true
	}
	if canceled {
		return ctx.Err()
	}
	if timedOut {
		return &incompleteError{err: procErr}
	}
	if procErr != nil {
		_ = killProcessGroup(cmd)
		return procErr
	}
	if drainErr != nil {
		_ = killProcessGroup(cmd)
		return drainErr
	}
	return nil
}

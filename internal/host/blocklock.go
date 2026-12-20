package host

import (
	"context"
	"sync"
)

type blockLock struct {
	token chan struct{}
	refs  int
}

var (
	blockLocksMu sync.Mutex
	blockLocks   = map[string]*blockLock{}
)

func lockBlock(ctx context.Context, id string) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	blockLocksMu.Lock()
	lock := blockLocks[id]
	if lock == nil {
		lock = &blockLock{token: make(chan struct{}, 1)}
		lock.token <- struct{}{}
		blockLocks[id] = lock
	}
	lock.refs++
	blockLocksMu.Unlock()

	releaseRef := func() {
		blockLocksMu.Lock()
		lock.refs--
		if lock.refs == 0 {
			delete(blockLocks, id)
		}
		blockLocksMu.Unlock()
	}

	select {
	case <-lock.token:
	case <-ctx.Done():
		releaseRef()
		return nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		lock.token <- struct{}{}
		releaseRef()
		return nil, err
	}
	return func() {
		lock.token <- struct{}{}
		releaseRef()
	}, nil
}

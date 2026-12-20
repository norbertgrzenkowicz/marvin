//go:build !unix

package desktop

func processAlive(pid int) bool { return false }

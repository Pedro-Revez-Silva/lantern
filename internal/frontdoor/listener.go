package frontdoor

import (
	"net"
	"strconv"
	"sync"
	"time"
)

const busyBody = `{"error":"Lantern is busy. Try again in a moment."}`

var busyResponse = []byte("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: " + strconv.Itoa(len(busyBody)) + "\r\n\r\n" + busyBody)

type cappedListener struct {
	net.Listener
	slots chan struct{}
}

func LimitConnections(listener net.Listener, limit int) net.Listener {
	return &cappedListener{Listener: listener, slots: make(chan struct{}, limit)}
}

func (l *cappedListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		select {
		case l.slots <- struct{}{}:
			return &slotConn{Conn: conn, release: func() { <-l.slots }}, nil
		default:
			refuseBusy(conn)
		}
	}
}

func refuseBusy(conn net.Conn) {
	_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
	_, _ = conn.Write(busyResponse)
	_ = conn.Close()
}

type slotConn struct {
	net.Conn
	once    sync.Once
	release func()
}

func (c *slotConn) Close() error {
	c.once.Do(c.release)
	return c.Conn.Close()
}

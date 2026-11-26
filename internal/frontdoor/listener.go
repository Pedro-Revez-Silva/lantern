package frontdoor

import (
	"context"
	"io"
	"net"
	"strconv"
	"sync"
	"time"
)

const (
	busyBody          = `{"error":"Lantern is busy. Try again in a moment."}`
	reservedForHealth = 8
)

var busyResponse = []byte("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: " + strconv.Itoa(len(busyBody)) + "\r\n\r\n" + busyBody)

type cappedListener struct {
	net.Listener
	slots    chan struct{}
	reserved chan struct{}
}

func LimitConnections(listener net.Listener, limit int) net.Listener {
	return &cappedListener{Listener: listener, slots: make(chan struct{}, limit), reserved: make(chan struct{}, reservedForHealth)}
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
		}
		select {
		case l.reserved <- struct{}{}:
			return &slotConn{Conn: conn, release: func() { <-l.reserved }, healthOnly: true}, nil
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
	once       sync.Once
	release    func()
	healthOnly bool
}

func (c *slotConn) Close() error {
	c.once.Do(c.release)
	return c.Conn.Close()
}

func (c *slotConn) CloseWrite() error {
	if closer, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return closer.CloseWrite()
	}
	return nil
}

func (c *slotConn) ReadFrom(source io.Reader) (int64, error) {
	if reader, ok := c.Conn.(io.ReaderFrom); ok {
		return reader.ReadFrom(source)
	}
	return io.Copy(struct{ io.Writer }{c.Conn}, source)
}

type healthOnlyKey struct{}

func connectionContext(ctx context.Context, conn net.Conn) context.Context {
	if slot, ok := conn.(*slotConn); ok && slot.healthOnly {
		return context.WithValue(ctx, healthOnlyKey{}, true)
	}
	return ctx
}

func healthOnly(ctx context.Context) bool {
	reserved, _ := ctx.Value(healthOnlyKey{}).(bool)
	return reserved
}

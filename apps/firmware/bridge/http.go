package main

import (
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// Room for a full snapshot replay (the longest lyrics we keep, plus the rest)
// with space to spare for whatever arrives while the UI is still reading it.
const uiQueue = 8192

type uiClient struct {
	conn *websocket.Conn
	out  chan []byte
}

// enqueue never blocks: a UI that has stopped reading is dropped, and will
// reconnect and receive a fresh snapshot.
func (c *uiClient) enqueue(msg []byte) {
	select {
	case c.out <- msg:
	default:
		c.conn.Close()
	}
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 64 << 10,
	// Only ever reachable on loopback; the UI may be loaded from file://.
	CheckOrigin: func(*http.Request) bool { return true },
}

func serveHTTP(addr, uiDir string, b *bridge) error {
	mux := http.NewServeMux()

	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		c := &uiClient{conn: conn, out: make(chan []byte, uiQueue)}
		b.addClient(c)
		log.Printf("ui: client connected (%s)", r.RemoteAddr)

		go func() {
			ping := time.NewTicker(10 * time.Second)
			defer ping.Stop()
			for {
				select {
				case msg, ok := <-c.out:
					if !ok {
						return
					}
					conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
					if conn.WriteMessage(websocket.TextMessage, msg) != nil {
						conn.Close()
						return
					}
				case <-ping.C:
					conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
					if conn.WriteMessage(websocket.PingMessage, nil) != nil {
						conn.Close()
						return
					}
				}
			}
		}()

		conn.SetReadLimit(64 << 10)
		for {
			_, msg, err := conn.ReadMessage()
			if err != nil {
				break
			}
			b.onUIMessage(msg)
		}
		b.removeClient(c)
		conn.Close()
		log.Printf("ui: client disconnected")
	})

	mux.HandleFunc("/art/", func(w http.ResponseWriter, r *http.Request) {
		art := b.currentArt()
		want := strings.TrimPrefix(r.URL.Path, "/art/")
		if art == nil || strconv.Itoa(art.serial) != want {
			http.NotFound(w, r)
			return
		}
		mime := art.mime
		if mime == "" {
			mime = "image/jpeg"
		}
		w.Header().Set("Content-Type", mime)
		w.Header().Set("Content-Length", strconv.Itoa(len(art.data)))
		w.Header().Set("Cache-Control", "no-store")
		// lets the UI read pixels back (for colour extraction) even from file://
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Write(art.data)
	})

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Write([]byte("ok " + version + "\n"))
	})

	if uiDir != "" {
		fs := http.FileServer(http.Dir(uiDir))
		mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			fs.ServeHTTP(w, r)
		}))
	}

	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Printf("http: listening on %s (ui=%s)", addr, uiDir)
	return srv.ListenAndServe()
}

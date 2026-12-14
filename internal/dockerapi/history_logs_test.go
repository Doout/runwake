package dockerapi

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
)

func TestHistoryLogsUseExactIDAndBoundedWindow(t *testing.T) {
	id, other := strings.Repeat("a", 64), strings.Repeat("b", 64)
	inspectedID := id
	logCalls := 0
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case "/v1.55/containers/" + id + "/json":
			_, _ = fmt.Fprintf(w, `{"Id":%q,"Name":"/app","State":{},"Config":{}}`, inspectedID)
		case "/v1.55/containers/" + id + "/logs":
			logCalls++
			q := r.URL.Query()
			if q.Get("since") != "100" || q.Get("until") != "340" || q.Get("follow") != "0" || q.Get("tail") != "3000" {
				t.Errorf("unexpected log query: %v", q)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer engine.Close()
	client, err := New(engine.URL, TLSMaterial{})
	if err != nil {
		t.Fatal(err)
	}
	req := model.StreamRequest{Name: id, ExpectedRuntimeUID: id, LogSince: 100, LogUntil: 340}
	if err := client.StreamContainer(context.Background(), req, make(chan model.ActivityRecord, 10)); err != nil {
		t.Fatal(err)
	}
	inspectedID = other
	if err := client.StreamContainer(context.Background(), req, make(chan model.ActivityRecord, 10)); err == nil {
		t.Fatal("accepted a different container with the same name")
	}
	if logCalls != 1 {
		t.Fatalf("log calls = %d", logCalls)
	}
}

func TestLogStreamWithoutContentType(t *testing.T) {
	const message = "2026-12-14T18:52:47.591078269Z fixture log\n"
	for _, tc := range []struct {
		name  string
		body  []byte
		level string
	}{
		{name: "multiplexed", body: dockerFrame(2, message), level: "stderr"},
		{name: "plain text", body: []byte(message), level: "log"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/version":
					_, _ = fmt.Fprint(w, `{"ApiVersion":"1.41"}`)
				case "/v1.41/containers/app/json":
					_, _ = fmt.Fprint(w, `{"Id":"fixture","Name":"/app"}`)
				case "/v1.41/containers/fixture/logs":
					w.Header()["Content-Type"] = nil
					_, _ = w.Write(tc.body)
				default:
					http.NotFound(w, r)
				}
			}))
			defer engine.Close()
			client, err := New(engine.URL, TLSMaterial{})
			if err != nil {
				t.Fatal(err)
			}
			records := make(chan model.ActivityRecord, 10)
			if err := client.StreamContainer(context.Background(), model.StreamRequest{Name: "app"}, records); err != nil {
				t.Fatal(err)
			}
			if len(records) != 2 {
				t.Fatalf("expected a state and log record, got %d records", len(records))
			}
			<-records // Initial container state.
			if log := <-records; log.Message != "fixture log" || log.Level != tc.level || log.Timestamp.Nanosecond() != 591078269 {
				t.Fatalf("unexpected log: %+v", log)
			}
		})
	}
}

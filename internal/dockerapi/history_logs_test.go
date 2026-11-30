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

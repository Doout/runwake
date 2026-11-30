package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"
)

func TestEmbeddedAssetsRevalidateAcrossUpgrades(t *testing.T) {
	assets := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("index")},
		"app.js":     &fstest.MapFile{Data: []byte("app")},
	}
	for _, target := range []string{"/", "/app.js?v=old"} {
		response := httptest.NewRecorder()
		spaHandler(assets).ServeHTTP(response, httptest.NewRequest(http.MethodGet, target, nil))
		if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("%s: status %d, Cache-Control %q", target, response.Code, response.Header().Get("Cache-Control"))
		}
	}
}

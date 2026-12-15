package activity

import (
	"context"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func TestUnsubscribeFromEndedStreamKeepsReplacementSubscriber(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	emit := make(chan struct{})
	providers := []provider.Provider{
		activityTestProvider{stream: func(context.Context, chan<- model.ActivityRecord) error { return nil }},
		activityTestProvider{stream: func(ctx context.Context, out chan<- model.ActivityRecord) error {
			select {
			case <-emit:
			case <-ctx.Done():
				return ctx.Err()
			}
			select {
			case out <- model.ActivityRecord{Message: "replacement"}:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}},
	}
	manager := NewManager(activityTestFactory(func() provider.Provider {
		p := providers[0]
		providers = providers[1:]
		return p
	}))
	manager.linger = 0
	connection := model.Connection{}
	request := model.StreamRequest{ConnectionID: "docker", Kind: "Container", Name: "web"}
	ended, unsubscribeEnded, err := manager.Subscribe(ctx, connection, request)
	if err != nil {
		t.Fatal(err)
	}
	defer unsubscribeEnded()
	select {
	case _, open := <-ended:
		if open {
			t.Fatal("first stream should end without records")
		}
	case <-ctx.Done():
		t.Fatal("first stream did not end")
	}

	replacement, unsubscribeReplacement, err := manager.Subscribe(ctx, connection, request)
	if err != nil {
		t.Fatal(err)
	}
	defer unsubscribeReplacement()
	unsubscribeEnded()
	close(emit)
	select {
	case record, open := <-replacement:
		if !open || record.Message != "replacement" {
			t.Fatalf("replacement subscriber lost its record after old unsubscribe: open=%t, record=%+v", open, record)
		}
	case <-ctx.Done():
		t.Fatal("replacement subscriber did not receive its record")
	}
}

type activityTestFactory func() provider.Provider

func (f activityTestFactory) ProviderFor(model.Connection) (provider.Provider, error) {
	return f(), nil
}

type activityTestProvider struct {
	provider.Provider
	stream func(context.Context, chan<- model.ActivityRecord) error
}

func (p activityTestProvider) Stream(ctx context.Context, _ model.StreamRequest, out chan<- model.ActivityRecord) error {
	return p.stream(ctx, out)
}

func TestRecordMatchesStreamScope(t *testing.T) {
	request := model.StreamRequest{Pod: "web-a", Container: "app"}
	tests := []struct {
		name   string
		record model.ActivityRecord
		match  bool
	}{
		{name: "selected source", record: model.ActivityRecord{Pod: "web-a", Container: "app"}, match: true},
		{name: "other pod", record: model.ActivityRecord{Pod: "web-b", Container: "app"}, match: false},
		{name: "other container", record: model.ActivityRecord{Pod: "web-a", Container: "sidecar"}, match: false},
		{name: "global stream status", record: model.ActivityRecord{Source: "runwake", Message: "connected"}, match: true},
		{name: "pod event", record: model.ActivityRecord{Pod: "web-a", Source: "kubernetes-event"}, match: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := recordMatchesStreamScope(request, test.record); got != test.match {
				t.Fatalf("recordMatchesStreamScope() = %v, want %v", got, test.match)
			}
		})
	}
}

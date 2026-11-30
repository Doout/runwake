package model

import "time"

type DockerResourceInventory struct {
	ConnectionID string                   `json:"connection_id"`
	ObservedAt   time.Time                `json:"observed_at"`
	Images       DockerResourceCollection `json:"images"`
	Volumes      DockerResourceCollection `json:"volumes"`
	Networks     DockerResourceCollection `json:"networks"`
}

type DockerResourceCollection struct {
	Status string           `json:"status"`
	Items  []DockerResource `json:"items"`
}

type DockerResource struct {
	ID             string                    `json:"id"`
	Name           string                    `json:"name"`
	Driver         string                    `json:"driver,omitempty"`
	Scope          string                    `json:"scope,omitempty"`
	CreatedAt      string                    `json:"created_at,omitempty"`
	SizeBytes      *int64                    `json:"size_bytes,omitempty"`
	Tags           []string                  `json:"tags,omitempty"`
	ComposeProject string                    `json:"compose_project,omitempty"`
	ComposeName    string                    `json:"compose_name,omitempty"`
	Usage          string                    `json:"usage"`
	ReferenceCount int                       `json:"reference_count"`
	References     []DockerResourceReference `json:"references,omitempty"`
}

type DockerResourceReference struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	State          string `json:"state,omitempty"`
	ComposeProject string `json:"compose_project,omitempty"`
	ComposeService string `json:"compose_service,omitempty"`
}

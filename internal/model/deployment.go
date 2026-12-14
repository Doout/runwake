package model

// DeploymentSpec is the portable portion of a managed single-container app.
type DeploymentSpec struct {
	Name          string            `json:"name"`
	Image         string            `json:"image"`
	ImageDigest   string            `json:"image_digest,omitempty"`
	VolumePath    string            `json:"volume_path,omitempty"`
	HostPort      int               `json:"host_port,omitempty"`
	ContainerPort int               `json:"container_port,omitempty"`
	Env           map[string]string `json:"-"`
}

type DeploymentInstance struct {
	RestartPolicy string `json:"restart_policy"`
	ContainerID   string `json:"container_id"`
	VolumeName    string `json:"volume_name,omitempty"`
	ImageDigest   string `json:"image_digest"`
	ImageID       string `json:"image_id"`
	Fingerprint   string `json:"fingerprint"`
	Running       bool   `json:"running"`
	Ready         bool   `json:"ready"`
}

type DeploymentPlacement struct {
	ConnectionID string             `json:"connection_id"`
	PlacementID  string             `json:"placement_id"`
	NodeID       string             `json:"node_id"`
	EndpointKey  string             `json:"endpoint_key"`
	Instance     DeploymentInstance `json:"instance"`
}

type Deployment struct {
	ID         string                `json:"id"`
	Spec       DeploymentSpec        `json:"spec"`
	Placement  DeploymentPlacement   `json:"placement"`
	Pending    *DeploymentPlacement  `json:"pending,omitempty"`
	Retained   []DeploymentPlacement `json:"retained,omitempty"`
	Generation int                   `json:"generation"`
	Status     string                `json:"status"`
	Message    string                `json:"message,omitempty"`
}

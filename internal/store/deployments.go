package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"

	"github.com/Doout/runwake/internal/model"
)

const deploymentFile = "deployments.json"

var ErrDeploymentNameInUse = errors.New("a managed deployment already uses this app name")

type storedDeployment struct {
	model.Deployment
	EncryptedEnv []byte `json:"encrypted_environment,omitempty"`
}

// ListDeployments returns the saved deployments without decrypting their environments.
func (s *Store) ListDeployments() ([]model.Deployment, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	records, err := s.readDeployments()
	if err != nil {
		return nil, err
	}
	deployments := make([]model.Deployment, 0, len(records))
	for _, id := range slices.Sorted(maps.Keys(records)) {
		deployments = append(deployments, records[id].Deployment)
	}
	return deployments, nil
}

// GetDeployment loads the complete specification for use by the deployment controller.
func (s *Store) GetDeployment(id string, secrets *SecretStore) (model.Deployment, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	records, err := s.readDeployments()
	if err != nil {
		return model.Deployment{}, err
	}
	record, ok := records[id]
	if !ok {
		return model.Deployment{}, os.ErrNotExist
	}
	if len(record.EncryptedEnv) > 0 {
		if secrets == nil {
			return model.Deployment{}, errors.New("deployment environment requires a secret store")
		}
		data, err := secrets.unseal(record.EncryptedEnv, deploymentEnvironmentScope(id))
		if err != nil {
			return model.Deployment{}, fmt.Errorf("load deployment environment: %w", err)
		}
		if err := json.Unmarshal(data, &record.Spec.Env); err != nil {
			return model.Deployment{}, errors.New("invalid stored deployment environment")
		}
	}
	return record.Deployment, nil
}

func (s *Store) SaveDeployment(deployment model.Deployment, secrets *SecretStore) error {
	if deployment.ID == "" {
		return errors.New("deployment ID is required")
	}
	record := storedDeployment{Deployment: deployment}
	record.Spec.Env = nil
	if len(deployment.Spec.Env) > 0 {
		if secrets == nil {
			return errors.New("deployment environment requires a secret store")
		}
		data, err := json.Marshal(deployment.Spec.Env)
		if err != nil {
			return fmt.Errorf("encode deployment environment: %w", err)
		}
		record.EncryptedEnv, err = secrets.seal(data, deploymentEnvironmentScope(deployment.ID))
		if err != nil {
			return fmt.Errorf("encrypt deployment environment: %w", err)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	records, err := s.readDeployments()
	if err != nil {
		return err
	}
	if _, exists := records[deployment.ID]; !exists {
		for _, current := range records {
			if current.Spec.Name == deployment.Spec.Name && current.Status != "retired" &&
				(current.Status != "failed" || current.Placement.Instance.ContainerID != "" || current.Route != nil) {
				return ErrDeploymentNameInUse
			}
		}
	}
	records[deployment.ID] = record
	return s.writeDeployments(records)
}

// RecoverInterruptedDeployments is called at startup, before any deployment can run.
func (s *Store) RecoverInterruptedDeployments() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	records, err := s.readDeployments()
	if err != nil {
		return err
	}
	changed := false
	for id, record := range records {
		switch record.Status {
		case "suspending":
			// The staged target was verified stopped. Source stop begins only after entering "stopping".
			if record.Pending != nil {
				record.Retained = append(record.Retained, *record.Pending)
				record.Pending = nil
			}
			record.Status = "route_pending"
			record.Message = "Runwake restarted while suspending routing. Retry routing on the source before moving again."
			records[id] = record
			changed = true
		case "reserving":
			record.Status = "failed"
			record.Message = "Runwake restarted while reserving the hostname, before container preparation. Retire this deployment to release its reservation."
			records[id] = record
			changed = true
		case "preparing", "starting", "staging", "stopping", "copying", "activating", "rolling_back":
			record.Message = "Runwake restarted during " + record.Status + ". Inspect the recorded placements and verify their restart policies before starting a single instance."
			if record.Pending != nil && record.Spec.VolumePath != "" {
				record.Message += " Confirm which volume contains the current data."
			}
			record.Status = "interrupted"
			records[id] = record
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return s.writeDeployments(records)
}

func deploymentEnvironmentScope(id string) string {
	return "deployment-environment:" + id
}

func (s *Store) readDeployments() (map[string]storedDeployment, error) {
	records := make(map[string]storedDeployment)
	data, err := os.ReadFile(filepath.Join(s.dir, deploymentFile))
	if errors.Is(err, os.ErrNotExist) {
		return records, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read deployments: %w", err)
	}
	if err := json.Unmarshal(data, &records); err != nil {
		return nil, fmt.Errorf("decode deployments: %w", err)
	}
	if records == nil {
		return nil, errors.New("invalid deployment records")
	}
	for id, record := range records {
		if id == "" || record.ID != id {
			return nil, errors.New("invalid deployment record")
		}
	}
	return records, nil
}

func (s *Store) writeDeployments(records map[string]storedDeployment) error {
	tmp, err := os.CreateTemp(s.dir, ".deployments-*.tmp")
	if err != nil {
		return err
	}
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
	}()
	encoder := json.NewEncoder(tmp)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(records); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), filepath.Join(s.dir, deploymentFile))
}

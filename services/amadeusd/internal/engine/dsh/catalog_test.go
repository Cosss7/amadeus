package dsh

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// The subprocess receives the same profile patch and environment as native dsh.
func TestModelCatalogFixture(t *testing.T) {
	output := os.Getenv("AMADEUS_DSH_CATALOG_FILE")
	if output == "" {
		return
	}
	profileAt := slices.Index(os.Args, "--profile")
	patchAt := slices.Index(os.Args, "--patch")
	if profileAt < 0 || patchAt < 0 || os.Getenv("AMADEUS_DSH_CATALOG_PROVIDER") != "" {
		t.Fatal("missing native catalog query")
	}
	profile := os.Args[profileAt+1]
	patch := os.Args[patchAt+1]
	home := os.Getenv("DSH_HOME")
	witness, err := json.Marshal([]string{filepath.Dir(patch), home})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(os.Args[3], "witness-"+profile+".json"), witness, 0600); err != nil {
		t.Fatal(err)
	}
	var catalog string
	switch profile {
	case "sdk":
		catalog = `{"provider":"native-provider","defaultModel":"native-default","models":[{"id":"sdk-flash","reasoningEfforts":["high"]},{"id":"native-default"}]}`
	case routerProfileName:
		content, err := os.ReadFile(patch)
		if err != nil || !strings.Contains(string(content), "amadeus-thread-tools\n  disabled: true") || home == os.Args[3] {
			t.Fatalf("router probe did not use the isolated tool profile: %v", err)
		}
		catalog = `{"models":[{"id":"router-flash","reasoningEfforts":["low"]}]}`
	default:
		return
	}
	if err := os.WriteFile(output, []byte(catalog), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestDiscoverRegistrationUsesNativeCatalogPerRoleAndProfile(t *testing.T) {
	home := t.TempDir()
	const failedProfile = "broken-sdk"
	profileDir := filepath.Join(home, "profiles", failedProfile)
	if err := os.MkdirAll(profileDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profileDir, "package.json"), []byte(`{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-sdk-app"]}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	driver := &Driver{Options: Options{
		Command: []string{os.Args[0], "-test.run=^TestModelCatalogFixture$", "--", home},
		Profile: "sdk",
		Home:    home,
	}}
	if err := driver.DiscoverRegistration(t.Context()); err == nil || !strings.Contains(err.Error(), failedProfile) {
		t.Fatalf("missing failed profile diagnostic: %v", err)
	}
	worker := driver.RegistrationChoices()
	if worker.DefaultModel != "native-default" || worker.DefaultModelsByProfile["sdk"] != "native-default" ||
		worker.DefaultModelsByProfile[failedProfile] != "" || len(worker.ModelsByProfile[failedProfile]) != 0 {
		t.Fatalf("wrong Worker defaults: %+v", worker)
	}
	catalog := driver.catalogFor("sdk", false)
	if catalog.executionProvider("") != "native-provider" || catalog.executionProvider("override") != "override" {
		t.Fatalf("wrong provider selection: %+v", catalog)
	}
	native := worker.ModelsByProfile["sdk"]
	if len(native) != 2 || native[1].ID != "native-default" || native[1].ReasoningEfforts == nil {
		t.Fatalf("missing native catalog or empty effort array: %+v", native)
	}
	router := driver.RouterRegistrationChoices()
	if router.DefaultModel != "router-flash" || len(router.Models) != 1 ||
		!slices.Equal(router.Models[0].ReasoningEfforts, []string{"low"}) {
		t.Fatalf("wrong Router catalog: %+v", router)
	}
	for _, profile := range []string{"sdk", failedProfile, routerProfileName} {
		data, err := os.ReadFile(filepath.Join(home, "witness-"+profile+".json"))
		if err != nil {
			t.Fatal(err)
		}
		var witness []string
		if err := json.Unmarshal(data, &witness); err != nil || len(witness) != 2 {
			t.Fatalf("wrong fixture paths: %s", data)
		}
		if _, err := os.Stat(witness[0]); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("dsh probe artifacts remain for %s: %v", profile, err)
		}
		if profile == routerProfileName {
			if _, err := os.Stat(witness[1]); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("dsh Router probe home remains: %v", err)
			}
		} else if witness[1] != home {
			t.Fatalf("dsh used a different Worker home: %s", witness[1])
		}
	}
	if _, err := os.Stat(filepath.Join(home, routerProfileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Router probe wrote a persistent history: %v", err)
	}
}

func TestExecutionModelWithoutNativeCatalog(t *testing.T) {
	catalog := modelCatalog{}
	if model, err := catalog.executionModel("", officialProvider); model != sdkFallbackModel || err != nil {
		t.Fatalf("official SDK fallback: %q (%v)", model, err)
	}
	if _, err := catalog.executionModel("", "other-provider"); err == nil {
		t.Fatal("expected missing native default for a custom provider")
	}
	if model, err := catalog.executionModel("manual", "other-provider"); model != "manual" || err != nil {
		t.Fatalf("manual model: %q (%v)", model, err)
	}
	if err := catalog.validateReasoningEffort("manual", map[string]json.RawMessage{ReasoningEffortOption: json.RawMessage(`"high"`)}); err != nil {
		t.Fatalf("model without native metadata should reach native validation: %v", err)
	}
}

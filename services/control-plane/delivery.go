package main

import (
	"fmt"
	"mime"
	"net/http"

	p "github.com/Cosss7/tina/packages/protocol"
	"github.com/Cosss7/tina/services/control-plane/internal/project"
)

// File bytes are read on demand; board polling only needs delivery metadata.
func reportMetadata(report *project.Report) *project.Report {
	if report == nil || report.Delivery == nil {
		return report
	}
	copy := *report
	delivery := *report.Delivery
	delivery.Artifacts = append([]p.DeliveryArtifact{}, delivery.Artifacts...)
	for i := range delivery.Artifacts {
		delivery.Artifacts[i].Data = nil
	}
	copy.Delivery = &delivery
	return &copy
}

func (a *API) deliveryArtifact(w http.ResponseWriter, r *http.Request) {
	detail, err := a.projects.InspectRun(r.Context(), r.URL.Query().Get("project"), r.PathValue("id"))
	if err != nil {
		a.reply(w, nil, err, 200)
		return
	}
	if detail.Report != nil && detail.Report.Delivery != nil {
		for _, artifact := range detail.Report.Delivery.Artifacts {
			if artifact.Name != r.PathValue("name") {
				continue
			}
			w.Header().Set("Content-Type", artifact.MediaType)
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Cache-Control", "private, no-store")
			w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": artifact.Name}))
			w.Header().Set("Content-Length", fmt.Sprint(len(artifact.Data)))
			w.Write(artifact.Data)
			return
		}
	}
	writeError(w, 404, "not_found", "Delivery artifact not found")
}

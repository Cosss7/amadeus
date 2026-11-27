package app

import (
	"net"
	"net/http"
	"strings"
)

func localOnly(next http.Handler) http.Handler {
	handler := http.NewCrossOriginProtection().Handler(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = strings.Trim(r.Host, "[]")
		}
		if !strings.EqualFold(host, "localhost") && !net.ParseIP(host).IsLoopback() {
			writeError(w, http.StatusForbidden, "invalid_host", "请使用本机地址打开 Amadeus")
			return
		}
		handler.ServeHTTP(w, r)
	})
}

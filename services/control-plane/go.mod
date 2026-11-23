module github.com/Cosss7/amadeus/services/control-plane

go 1.24.0

require (
	github.com/coder/websocket v1.8.15
	modernc.org/sqlite v1.39.1
)

require (
	github.com/alexedwards/scs/sqlite3store v0.0.0-20261119174900-ed2e92329119
	github.com/alexedwards/scs/v2 v2.9.0
	github.com/yuin/goldmark v1.8.7
	golang.org/x/crypto v0.48.0
)

require gopkg.in/yaml.v3 v3.0.1 // indirect

require (
	github.com/Cosss7/amadeus/packages/protocol v0.0.0
	github.com/Cosss7/amadeus/packages/startup v0.0.0
	github.com/dustin/go-humanize v1.0.1 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/mattn/go-isatty v0.0.20 // indirect
	github.com/ncruces/go-strftime v0.1.9 // indirect
	github.com/remyoudompheng/bigfft v0.0.0-20230129092748-24d4a6f8daec // indirect
	golang.org/x/exp v0.0.0-20250620022241-b7579e27df2b // indirect
	golang.org/x/sys v0.41.0 // indirect
	modernc.org/libc v1.66.10 // indirect
	modernc.org/mathutil v1.7.1 // indirect
	modernc.org/memory v1.11.0 // indirect
)

replace github.com/Cosss7/amadeus/packages/protocol => ../../packages/protocol

replace github.com/Cosss7/amadeus/packages/startup => ../../packages/startup

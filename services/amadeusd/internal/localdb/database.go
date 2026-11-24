package localdb

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/filelock"
	_ "modernc.org/sqlite"
)

// Keep the initial version until a release decision. Recreate development databases after schema changes.
const schemaVersion = 1
const applicationID = 0x414d4442 // AMDB
const connectionOptions = "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"

type Database struct {
	DB   *sql.DB
	lock *filelock.Lock
}

func Open(filename string, initialize ...func(*sql.Tx) error) (_ *Database, result error) {
	if filename == "" {
		return nil, errors.New("database path is required")
	}
	store := &Database{}
	defer func() {
		if result != nil {
			result = errors.Join(result, store.Close())
		}
	}()
	dsn := ":memory:?" + connectionOptions
	if filename != ":memory:" {
		absolute, err := filepath.Abs(filename)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(absolute), 0700); err != nil {
			return nil, err
		}
		ownership, err := filelock.Acquire(absolute + ".lock")
		if err != nil {
			return nil, fmt.Errorf("lock local database %q: %w", absolute, err)
		}
		store.lock = ownership
		u := url.URL{Scheme: "file", Path: filepath.ToSlash(absolute), RawQuery: connectionOptions}
		if len(u.Path) > 1 && u.Path[1] == ':' {
			u.Path = "/" + u.Path
		}
		dsn = u.String()
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	store.DB = db
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if err := validate(db); err != nil {
		return nil, err
	}
	if _, err := db.Exec("pragma journal_mode=WAL"); err != nil {
		return nil, err
	}
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	for _, init := range initialize {
		if err := init(tx); err != nil {
			return nil, err
		}
	}
	if _, err := tx.Exec(fmt.Sprintf("pragma application_id=%d; pragma user_version=%d;", applicationID, schemaVersion)); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return store, nil
}

func validate(db *sql.DB) error {
	var application, version, tables int
	if err := db.QueryRow("pragma application_id").Scan(&application); err != nil {
		return err
	}
	if err := db.QueryRow("pragma user_version").Scan(&version); err != nil {
		return err
	}
	if application == applicationID && version == schemaVersion {
		return nil
	}
	if err := db.QueryRow("select count(*) from sqlite_master where type='table' and name not like 'sqlite_%'").Scan(&tables); err != nil {
		return err
	}
	if application == 0 && version == 0 && tables == 0 {
		return nil
	}
	return errors.New("database is not a current Amadeus local database; create a new database")
}

func (d *Database) Close() error {
	var err error
	if d.DB != nil {
		err = d.DB.Close()
	}
	if d.lock != nil {
		err = errors.Join(err, d.lock.Close())
	}
	return err
}

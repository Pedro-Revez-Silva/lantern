package store

import (
	"bytes"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAdoptNovemberHouseholdSchema(t *testing.T) {
	path := novemberHouseholdDatabase(t, "")
	ctx := t.Context()
	_, release, err := PrepareSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	db, err := sql.Open("sqlite", databaseURI(path, "ro"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	expected, err := completeSchema(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateSchema(ctx, db, expected); err != nil {
		t.Fatal(err)
	}
	actual, err := schemaObjects(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	if len(actual) != len(expected) || !everySchemaObjectPresent(expected, actual) {
		t.Fatal("adopted schema differs from the complete fresh schema")
	}
	var name, password string
	var accountCanRecord, profileCanRecord int
	err = db.QueryRowContext(ctx, `SELECT p.name, a.password, a.can_record, p.can_record
		FROM profiles p JOIN accounts a ON p.account_id=a.id WHERE p.id='fixture-profile'`).
		Scan(&name, &password, &accountCanRecord, &profileCanRecord)
	if err != nil {
		t.Fatal(err)
	}
	if name != "Profile" || password != "fixture" || accountCanRecord != 0 || profileCanRecord != 1 {
		t.Fatal("adoption changed the fixture household")
	}
}

func TestRefuseUnsupportedNovemberHouseholdSchema(t *testing.T) {
	for _, test := range []struct{ name, change, errorText string }{
		{"unknown column", "ALTER TABLE accounts ADD COLUMN unknown_extra TEXT", "unsupported definition for table accounts"},
		{"changed account restriction", "UPDATE accounts SET can_watch_tv=0", "cannot remove accounts.can_watch_tv: it contains values other than the legacy default 1"},
		{"changed profile restriction", "UPDATE profiles SET can_watch_tv=0", "cannot remove profiles.can_watch_tv: it contains values other than the legacy default 1"},
	} {
		t.Run(test.name, func(t *testing.T) {
			path := novemberHouseholdDatabase(t, test.change)
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			_, release, err := PrepareSchema(t.Context(), path, true)
			if err == nil {
				release()
				t.Fatal("adopted an unsupported database")
			}
			if !strings.Contains(err.Error(), test.errorText) {
				t.Fatal(err)
			}
			after, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(before, after) {
				t.Fatal("refused adoption changed the database")
			}
		})
	}
}

func novemberHouseholdDatabase(t *testing.T, change string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	schema, err := os.ReadFile("testdata/node-household-20261115.sql")
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.ExecContext(t.Context(), "PRAGMA journal_mode=WAL; BEGIN;\n"+string(schema)+`
		INSERT INTO accounts(id,username,name,password,can_record) VALUES ('fixture-house','fixture-house','House','fixture',0);
		INSERT INTO profiles(id,account_id,name,avatar) VALUES ('fixture-profile','fixture-house','Profile','blue');
		`+change+`; COMMIT;`); err != nil {
		t.Fatal(err)
	}
	return path
}

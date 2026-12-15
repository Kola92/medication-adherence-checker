/* eslint-disable camelcase */
exports.shorthands = undefined;

// Emails used to be stored exactly as typed, so "Kola@x.com" and
// "kola@x.com" could be two accounts, and signing in with different letter
// case failed. The API now lowercases every email it stores or looks up
// (normaliseEmail in services/auth.ts); this migration lowercases the rows
// already there and adds a CHECK so nothing can store mixed case again.
//
// If two existing accounts differ only in case, lowercasing would break the
// UNIQUE constraint, so the migration stops first and names how many there
// are. Merging or deleting one of them is a decision for a person, not for a
// migration.
exports.up = (pgm) => {
  pgm.sql(`
    DO $$
    DECLARE clashes integer;
    BEGIN
      SELECT count(*) INTO clashes FROM (
        SELECT lower(trim(email)) FROM users
         GROUP BY lower(trim(email))
        HAVING count(*) > 1
      ) dupes;
      IF clashes > 0 THEN
        RAISE EXCEPTION '% email(s) belong to more than one account when letter case is ignored. Resolve them before running this migration: SELECT lower(trim(email)), array_agg(id) FROM users GROUP BY 1 HAVING count(*) > 1', clashes;
      END IF;
    END
    $$;
  `);
  pgm.sql(`UPDATE users SET email = lower(trim(email)) WHERE email <> lower(trim(email))`);
  pgm.addConstraint('users', 'users_email_lowercase', {
    check: 'email = lower(trim(email))'
  });
};

// Leaves the emails lowercased: the original letter case is gone, and
// lowercase emails are valid under the old code too.
exports.down = (pgm) => {
  pgm.dropConstraint('users', 'users_email_lowercase');
};

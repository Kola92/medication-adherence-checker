/* eslint-disable camelcase */
exports.shorthands = undefined;

// Refresh token rotation: when /auth/refresh swaps a token for a new one,
// the old row is revoked and points at its successor here. A later attempt
// to use a token whose replaced_by is set is a replay of a stolen or stale
// token, which is how reuse detection tells it apart from a token revoked by
// logout (revoked_at set, replaced_by null). No foreign key: the successor is
// inserted in the same statement, and nothing reads through this link.
exports.up = (pgm) => {
  pgm.addColumn('refresh_tokens', {
    replaced_by: {
      type: 'uuid'
    }
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('refresh_tokens', 'replaced_by');
};

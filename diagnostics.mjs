// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/support", name: "createSupportDesk" },
  { from: "@absolutejs/support/health", name: "createSupportHealthChecks" },
];
function inspect(input, { absent, unknown }) {
  function support({ api, get, object, methods, limit }) {
    if (api === "createSupportDesk")
      methods("db", "select", "insert", "update");
    else if (get("database") !== absent && object("database")) {
      methods("database.db", "select");
      limit("database.answerWithinMs");
      limit("database.purgeGraceMs", 0);
    }
  }
  support(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "support diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};

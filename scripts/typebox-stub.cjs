// Minimal stand-in for `typebox` so unit tests can import the pi extension (pi supplies the real one).
const schema = () => ({});
exports.Type = { Object: schema, String: schema, Number: schema, Boolean: schema, Optional: schema, Record: schema, Any: schema, Array: schema };

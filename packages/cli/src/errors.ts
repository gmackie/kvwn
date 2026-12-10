import { Schema } from "effect"

/** A flag value the CLI could not interpret (exit code 1). */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
}) {}

// Every test must assert something: a test that runs code but checks nothing passes whatever the code does.
// `getBy...` queries throw when nothing matches, but they do not count; wrap them in expect(...).
// Installed by the quality kit (`qk init`); the guard counts edits to this file as loosening a check.
import { beforeEach, expect } from 'vitest'

beforeEach(() => {
  expect.hasAssertions()
})

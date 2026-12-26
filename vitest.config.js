import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    globals: true,
    // Corestore/Hyperswarm open slowly on older hardware; parallel files starve
    // each other. Serialize files and give storage hooks room to complete.
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 30000
  }
})
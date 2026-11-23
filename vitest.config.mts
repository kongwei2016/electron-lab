import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { '@shared': resolve('src/shared') }
  },
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    environment: 'node',
    // 集成测试会真实调用 ffmpeg 生成 / 剪辑视频
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      reportsDirectory: 'test-results/coverage',
      include: [
        'src/shared/**',
        'src/main/store/**',
        'src/main/security/**',
        'src/main/protocols/range.ts',
        'src/service/**'
      ]
    }
  }
})

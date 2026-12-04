export type TrimmerStats = { runs: number; saved: number }

declare module 'claude-code' {
  interface PluginState {
    trimmer: { isOn: boolean }
  }
}

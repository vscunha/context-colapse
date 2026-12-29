declare module 'claude-code' {
  interface PluginState {
    'context-collapse': {
      archive: StateFamily<string>
      archiveIndex: { id: string; chunks: number; chars: number; encoded: number }[]
      request: {
        version: 1
        commitProtocol: 2
        anchorId: string
        throughId: string
        count: number
        idsHash: string
        status: 'requested' | 'applied' | 'failed'
        reason?: string
        reported: boolean
        fallback?: boolean
      } | null
      pending: { anchorId: string; summary: string } | null
    }
  }
}

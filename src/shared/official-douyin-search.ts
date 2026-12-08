export const officialSearchIpc = { read: 'douyin:official-visible-search', cancel: 'douyin:official-cancel-search' } as const

export interface OfficialSearchItem {
  id: string
  title: string
  topics: string[]
  url: string
}

export interface OfficialSearchResult {
  status: 'ok' | 'empty' | 'login_required' | 'verification_required' | 'unavailable' | 'cancelled' | 'timeout' | 'busy'
  query: string
  items: OfficialSearchItem[]
}

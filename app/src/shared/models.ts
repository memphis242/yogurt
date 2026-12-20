export type ModelBlock = 'in-use' | 'downloading' | 'busy'
export type LocalModel = {
  id: string
  name: string
  purpose: string
  bytes: number
  inUse: boolean
  /** a notes model kept as a backup while another AI writes the notes */
  backup?: boolean
  fraction?: number
  blocked?: ModelBlock
}
/** a model this computer would use that isn't here: it can be downloaded from Settings → Models */
export type MissingModel = { id: string; name: string; purpose: string; bytes: number }
export type ModelInventory = { models: LocalModel[]; bytes: number; missing: MissingModel[] }
export type RemoveModelResult = 'removed' | 'missing' | 'failed' | ModelBlock

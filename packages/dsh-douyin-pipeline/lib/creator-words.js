const normalize = text => text.normalize('NFKC').replace(/\s/gu, '').toLowerCase()

// Check each published field independently, using the same matching rules as the pipeline.
export function blockedWords(brand, fields) {
  if (!Array.isArray(brand?.avoid) || !brand.avoid.length) return []
  const values = fields.filter(value => typeof value === 'string').map(normalize)
  return brand.avoid.filter(term => {
    if (typeof term !== 'string') return false
    const key = normalize(term)
    return key && values.some(value => value.includes(key))
  })
}

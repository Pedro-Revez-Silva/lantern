const MARKS = /\p{M}/gu

export function nameKey(name: string) {
  return name.normalize('NFKD').replace(MARKS, '').toLowerCase()
}

export function compareNames(a: string, b: string) {
  const left = nameKey(a),
    right = nameKey(b)
  if (left !== right) return left < right ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

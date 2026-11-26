export const compareCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export const groupDigits = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

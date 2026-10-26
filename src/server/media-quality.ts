/** Nominal class respects wide, cropped cinema frames and portrait orientation. */
export function resolutionHeight(width: number, height: number) {
  const wide = Math.max(width, height),
    short = Math.min(width, height)
  if (wide >= 3800 || short >= 2100) return 2160
  if (wide >= 2500 || short >= 1400) return 1440
  if (wide >= 1900 || short >= 1050) return 1080
  if (wide >= 1260 || short >= 700) return 720
  if (short >= 560) return 576
  if (short >= 470 || wide >= 840) return 480
  return Math.round(short)
}

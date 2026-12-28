// Open-Meteo dates a gust at the end of its interval. Wind, direction
// and marine fields describe the instant at the start. Use UTC seconds,
// including across midnight and changes in local daylight time.
export const forecastStamp = (variable: string, start: number) =>
  variable === 'wind_gusts_10m' ? start + 3600 : start;

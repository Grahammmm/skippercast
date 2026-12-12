export const HIGHLIGHT_COPY = {
  en: {
    title: 'Port highlights', nearby: 'Nearby area',
    landings: (boats: number, total: string, fish: string) => `${boats} charter boats reported. About ${total} ${fish} kept.`,
    peak: (months: string) => `Strong months · ${months}`,
    listed: 'In this guide', ramp: '1 ramp', tractor: '1 tractor launch', hoist: '1 hoist',
    kayak: '1 kayak launch', pier: '1 pier', jetty: '1 jetty', closed: 'pier closure reported',
    note: 'These are the leading published catches with guides for this reporting area. The number is for the first fish only. Boats are those that filed reports that year. Check availability locally.',
    basis: (name: string, district: string) => `Strong months for ${name} use the two highest survey months with enough data for private and rental boats in the ${district} district. Check current seasons separately.`,
    source: 'CDFW · Annual charter reports by port area',
  },
  es: {
    title: 'Lo más destacado', nearby: 'Zona cercana',
    landings: (boats: number, total: string, fish: string) => `${boats} barcos de pesca con pasajeros reportaron capturas. Se conservaron unos ${total} ejemplares de ${fish}.`,
    peak: (months: string) => `Meses destacados · ${months}`,
    listed: 'En esta guía', ramp: '1 rampa', tractor: '1 botadura con tractor', hoist: '1 grúa',
    kayak: '1 acceso para kayak', pier: '1 muelle', jetty: '1 escollera', closed: 'aviso de cierre del muelle',
    note: 'Mostramos las capturas publicadas más numerosas con guía para esta zona. La cifra es solo de la primera especie. Son los barcos que enviaron reportes ese año. Consulta la disponibilidad local.',
    basis: (name: string, district: string) => `Para ${name} mostramos los dos meses con mejores resultados y datos suficientes en la encuesta de embarcaciones privadas y de alquiler del distrito ${district}. Revisa la temporada actual por separado.`,
    source: 'CDFW · Reportes anuales de barcos de pesca con pasajeros por zona',
  },
} as const;

// The letter and the pages of "Tell me when this covers [port]" (server/port-news.ts), in both languages. The form's own words are web/landing/PortNews.tsx.
const en={
  mail:{subject:(port:string)=>`Confirm: news about ${port}`,text:(port:string)=>`You asked SkipperCast to write to you when trip alerts cover ${port}. Open this link and tap the button to confirm:`,button:'Confirm or remove',
    ignore:(days:number)=>`If you didn't ask for this, ignore this email. Without your tap the address is deleted after ${days} days.`,remove:'The same link takes you off the list at any time.'},
  title:(port:string)=>`News about ${port}`,
  ask:(port:string,address:string)=>`Shall we write to ${address} when trip alerts cover ${port}?`,confirm:'Yes, write to me',
  off:(port:string,address:string)=>`${address} is not confirmed for news about ${port}, and it can't be confirmed now. You can remove it.`,
  on:(port:string,address:string)=>`We will write to ${address} when trip alerts cover ${port}. Nothing else is sent.`,remove:'Remove my address',
  gone:'Your address is removed',goneText:'We keep nothing of it for this port.',
  dead:"This link doesn't work",deadText:'It may be too old, or the address was removed already.',
};
export type NewsCopy=typeof en;
const es:NewsCopy={
  mail:{subject:port=>`Confirma: noticias sobre ${port}`,text:port=>`Pediste a SkipperCast que te escriba cuando las alertas de viaje cubran ${port}. Abre este enlace y toca el botón para confirmar:`,button:'Confirmar o eliminar',
    ignore:days=>`Si no lo pediste, ignora este correo. Si nadie toca el botón, la dirección se borra después de ${days} días.`,remove:'El mismo enlace te quita de la lista cuando quieras.'},
  title:port=>`Noticias sobre ${port}`,
  ask:(port,address)=>`¿Te escribimos a ${address} cuando las alertas de viaje cubran ${port}?`,confirm:'Sí, escríbanme',
  off:(port,address)=>`${address} no está confirmada para recibir noticias sobre ${port}, y ahora no se puede confirmar. Puedes eliminarla.`,
  on:(port,address)=>`Te escribiremos a ${address} cuando las alertas de viaje cubran ${port}. No enviamos nada más.`,remove:'Eliminar mi dirección',
  gone:'Tu dirección está eliminada',goneText:'No guardamos nada de ella para este puerto.',
  dead:'Este enlace no funciona',deadText:'Puede ser demasiado antiguo, o la dirección ya se eliminó.',
};
export const NEWS_COPY:Readonly<Record<'en'|'es',NewsCopy>>={en,es};

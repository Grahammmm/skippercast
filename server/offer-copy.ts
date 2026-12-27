// The words of the offer (K-11), in both languages. Only the server reads them: they come with the page, never with the app.
// Every sentence the offer has to say is here. No price, no date and no number of seats is: they come from TRIP_OFFER (server/offer.ts).
import type {Plan} from './sale.ts';
import type {WHY} from './offer.ts';

/** How alerts reach him today: by what is really plugged in. */
export type Ways='texts'|'email'|'push';
const en={
  locale:'en-US',
  title:'Have your trips watched',
  intro:(trip:string)=>`Your trip: ${trip}. With a membership we check your saved trips against your own limits.`,
  get:'What you get',
  gets:['Up to 20 saved trips watched at a time, each against the wind, gust and sea limits you set.',
    'The evening before and the morning of a trip, a message says if the forecast is within your limits, close to them or above them, and from what hour.',
    'A message when the forecast gets worse, when a new official warning comes, and when we could not check.'],
  cost:'What it costs',
  price:(amount:string,plan:Plan['plan'])=>plan==='annual'?`${amount} a year.`:`${amount}, once.`,
  covers:{founding:(day:string)=>`It covers you through ${day}. It never renews.`,annual:(n:string)=>`It covers ${n} months. It renews only if you tick a box for that.`,pass:(n:string)=>`It covers ${n} days. It never renews.`} as Record<Plan['plan'],(what:string)=>string>,
  know:'What to know first',
  ways:{texts:'Alerts come by text, email and phone notification.',email:'Alerts start by email and phone notification. Texts are not on yet.',push:'Alerts start by phone notification. Email and texts are not on yet.'} as Record<Ways,string>,
  early:'The service may end early. If it does, we refund the unused months.',
  not:'It does not judge fog, trips offshore or inside San Luis Bay, or kayak, shore, dive and charter trips.',
  aid:'It is a planning aid. We never say that a trip is safe.',
  go:'Continue', goPass:'Continue with the pass', later:'Not now', home:'Back to SkipperCast', without:'Without it, one saved trip at a time still carries official warnings, free.',
  full:'Full for now', fullText:'All places are taken. Your saved trips stay as they are.',
  why:'What keeps you from it?', whyText:'One question, and you can skip it.', send:'Send', skip:'Skip',
  reasons:{price:'It costs too much','few-trips':'I go out too rarely','warnings-enough':'The official warnings are enough for me','not-sure':"I'm not sure it works",other:'Something else'} as Record<typeof WHY[number],string>,
  pass:'A shorter one: the pass', passText:'The same watch for a shorter time.',
  thanks:'Thank you', thanksText:"Your trip stays as it is. We won't ask again about this one.",
  none:'No offer here', noneText:'There is nothing to buy for this trip or this account.',
  signIn:'Sign in first', signInText:'We show this to the owner of a saved trip. If your account is from before January 1, 2027, everything is free for you through December 31, 2027.', signInLink:'Sign in',
  refused:'That did not come from this page', refusedText:'Nothing was changed. Go back and try again.', failed:"We can't show this page now", failedText:'Try again in a minute. Your saved trips are not affected.',
  skipLink:'Skip to content', card:'You can have your trips watched against your limits.', cardLink:'See what you get',
};
export type OfferCopy=typeof en;
const es:OfferCopy={
  locale:'es-US',
  title:'Vigilamos tus viajes',
  intro:trip=>`Tu viaje: ${trip}. Con una membresía comparamos el pronóstico de tus viajes guardados con tus propios límites.`,
  get:'Qué recibes',
  gets:['Vigilamos hasta 20 viajes guardados a la vez, según los límites de viento, rachas y mar que tú pones.',
    'La tarde anterior y la mañana del viaje te decimos en un mensaje si el pronóstico está dentro de tus límites, cerca de ellos o por encima, y desde qué hora.',
    'Te avisamos cuando el pronóstico empeora, cuando sale un nuevo aviso oficial y cuando no pudimos comprobar algo.'],
  cost:'Cuánto cuesta',
  price:(amount,plan)=>plan==='annual'?`${amount} al año.`:`${amount}, una sola vez.`,
  covers:{founding:day=>`Te cubre hasta el ${day}, incluido. No se renueva nunca.`,annual:n=>`Cubre ${n} meses. Se renueva solo si marcas una casilla para eso.`,pass:n=>`Cubre ${n} días. No se renueva nunca.`},
  know:'Lo que debes saber antes',
  ways:{texts:'Los avisos llegan por mensaje de texto, correo y notificación en el teléfono.',email:'Los avisos empiezan por correo y notificación en el teléfono. Los mensajes de texto todavía no están disponibles.',push:'Los avisos empiezan por notificación en el teléfono. El correo y los mensajes de texto todavía no están disponibles.'},
  early:'El servicio puede terminar antes de tiempo. Si pasa, devolvemos el dinero de los meses no usados.',
  not:'No evalúa la niebla, los viajes mar adentro o dentro de la bahía de San Luis, ni los viajes en kayak, desde la orilla, de buceo o en barco chárter.',
  aid:'Es una ayuda para planear. Nunca decimos que un viaje es seguro.',
  go:'Continuar', goPass:'Continuar con el pase', later:'Ahora no', home:'Volver a SkipperCast', without:'Sin ella, puedes tener un viaje guardado a la vez con avisos oficiales, gratis.',
  full:'Completo por ahora', fullText:'Todos los lugares están ocupados. Tus viajes guardados siguen como están.',
  why:'¿Qué te frena?', whyText:'Una sola pregunta, y puedes saltarla.', send:'Enviar', skip:'Saltar',
  reasons:{price:'Cuesta demasiado','few-trips':'Salgo muy poco','warnings-enough':'Los avisos oficiales me bastan','not-sure':'No sé si funciona',other:'Otra cosa'},
  pass:'Algo más corto: el pase', passText:'La misma vigilancia por menos tiempo.',
  thanks:'Gracias', thanksText:'Tu viaje sigue como está. No volveremos a preguntarte por este.',
  none:'Aquí no hay oferta', noneText:'No hay nada que comprar para este viaje o esta cuenta.',
  signIn:'Primero inicia sesión', signInText:'Esta página es para quien guardó el viaje. Si tu cuenta es de antes del 1 de enero de 2027, todo es gratis para ti hasta el 31 de diciembre de 2027.', signInLink:'Iniciar sesión',
  refused:'Eso no vino de esta página', refusedText:'No se cambió nada. Vuelve e inténtalo otra vez.', failed:'Ahora no podemos mostrar esta página', failedText:'Inténtalo otra vez en un minuto. Tus viajes guardados no se ven afectados.',
  skipLink:'Ir al contenido', card:'Podemos vigilar tus viajes según tus límites.', cardLink:'Mira qué recibes',
};
export const OFFER_COPY:Record<'en'|'es',OfferCopy>={en,es};

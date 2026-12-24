// The words around buying and ending a plan (K-12), in both languages. Only the server reads them. No price, no date and no number of places is here: they come from the
// setting (server/sale.ts) and from what was bought. What he agrees to before he pays is `agree` and `consent`: when a sentence of it changes, change VERSION too.
import type {PlanName} from './sale.ts';

export const VERSION='2027-01';
export type Stage='receipt'|'refused'|'refund'|'service ended'|'notice';
/** `last`, `refundUntil`, `ends`: days, "YYYY-MM-DD". */
export interface About {plan:PlanName;price:string;last:string;refundUntil:string;refused:string|null;/** Null: no day that he bought was left. */ back:string|null;ends:string;/** Days that he bought are left after `ends`. */ left:boolean}
export interface Deal {plan:'founding'|'pass';price:string;/** The last day it covers, or its days. */ day:string|null;days:number|null;refundUntil:string}
const words=(locale:string)=>({long:(day:string)=>new Intl.DateTimeFormat(locale,{dateStyle:'long',timeZone:'UTC'}).format(Date.parse(day+'T12:00:00Z'))});
const EN=words('en-US').long,ES=words('es-US').long;

const en={
  product:{founding:'SkipperCast founding membership',pass:'SkipperCast pass'},
  late:(price:string)=>`We couldn't give you a place: your payment came after it had been given back. You are not a member, and your full ${price} is on its way back to your card. It can take 5 to 10 days.`,
  of:{
    receipt:a=>`You're covered. You paid ${a.price} once, and we check your saved trips against your limits through ${EN(a.last)}. It never renews. Until ${EN(a.refundUntil)} a button on this page gives you the full price back.`,
    refused:a=>`We sent your ${a.price} back in full. ${a.refused==='exempt'?'Your account is from before January 1, 2027, so everything is free for you through December 31, 2027. There is nothing to pay.':a.refused==='covered already'?'You already have a plan, and a second one would bring you nothing.':'We have stopped selling plans.'} It can take 5 to 10 days to reach your card.`,
    refund:a=>`Your plan has ended, and your ${a.price} is on its way back to your card. It can take 5 to 10 days. We no longer check your trips against your limits.`,
    'service ended':a=>`The trip watch has ended. ${a.back?`We are sending ${a.back} back to your card for the days you didn't get. It can take 5 to 10 days.`:'You had all the days you paid for, so no money comes back.'} We no longer check your trips against your limits.`,
    notice:a=>`We are ending the trip watch. We check your trips through ${EN(a.ends)}. ${a.left?`After that day we send back the part of your ${a.price} that you didn't use, to your card.`:'You will have had all the days you paid for, so no money comes back.'} You don't have to do anything.`,
  } as Record<Stage,(a:About)=>string>,
  join:{founding:'Your founding membership',pass:'Your pass'},
  /** What he agrees to, line by line. It is stored as it stood. */
  consent:(d:Deal):string[]=>[
    `You pay ${d.price} once. Stripe takes the payment; we never see your card.`,
    d.day?`It covers you from the payment through ${EN(d.day)}, to midnight Pacific.`:`It covers you from the payment for ${d.days} days, to midnight Pacific on the last one.`,
    'It never renews. Nothing is charged later.',
    'We check up to 20 saved trips of your own boat against the wind, gust and sea limits you set, and message you the evening before, in the morning, and when it gets worse.',
    `Refund: until ${EN(d.refundUntil)}, or for 30 days after you pay if that is later, a button gives you the full price back. Your cover ends with it.`,
    'We may end the service early. Then we stop selling, tell you 30 days before, and pay back the days you did not get. If our alerts fail or our insurance lapses we may have to stop the same day.',
    'It does not judge fog, trips offshore or inside San Luis Bay, or kayak, shore, dive and charter trips.',
    'It is a planning aid. We never say that a trip is safe. You decide, and you check NWS before you go.'],
  agree:'I have read this and agree to it.',
  before:'Did you have a SkipperCast account before January 1, 2027?',beforeText:"Then don't pay: it's free for you through 2027.",beforeLink:'Sign in with your passkey',none:'No, I had no account before 2027.',
  pay:'Go to payment',tick:'Tick both boxes to go on. Nothing was charged.',changed:'The offer has changed since you opened this page. Read it again. Nothing was charged.',back:'Back',
  held:'Your place is held',heldText:(time:string)=>`We hold it until ${time}. Nothing is charged until you pay on Stripe's page.`,stripe:"Pay on Stripe's page",
  later:'Try again in an hour',laterText:"We can't reach Stripe just now. Nothing was charged, and a second try won't charge you twice.",
  notForYou:'There is nothing to buy for you',notForYouText:'You are covered already, or this account has a payment that is still open.',
  cancelled:'Nothing was charged',cancelledText:"You came back without paying. You can open Stripe's page again, or leave it.",again:'Go back to the offer',
  title:'Your plan',noPlan:'You have no plan. One saved trip at a time still carries official warnings, free.',checking:'Your payment is being confirmed',checkingText:'This takes a minute at most as a rule. Load this page again. You are not charged twice.',
  name:{founding:'Founding membership',annual:'Annual plan',pass:'Pass'} as Record<PlanName,string>,
  /** Before his account closes. What he says yes to; `back`: what the button would give him now, or null. */
  closing:(day:string,back:string|null,/** The service ends on this day, and waiting would bring money. */ends:string|null)=>`You're covered through ${EN(day)}. Closing your account ends that at once: we stop checking your trips against your limits. ${back?`We send your ${back} back to your card. It can take 5 to 10 days.`:ends?`No money comes back if you close it now. If you keep your account, we pay back the days you didn't use after ${EN(ends)}.`:'No money comes back: the time for a full refund is over.'}`,
  /** The same while a bank has the money of the plan. `back`: he is still in the time of the full refund. */
  closingHeld:(price:string,back:boolean)=>`Your bank is looking at your payment of ${price}. If you close your account now, your plan ends for good, whatever the bank decides. ${back?`If it decides for us, we send your ${price} back to your card.`:'If it decides for us, no money comes back.'}`,
  covered:(day:string)=>`You're covered through ${EN(day)}.`,receipt:'Receipt',paid:(price:string,day:string)=>`${price}, paid once on ${EN(day)}`,never:'It never renews.',number:'Order',returned:(price:string)=>`${price} sent back to your card.`,disputed:'Your bank is looking at this payment. Until it decides, your trips are not checked against your limits.',
  ends:(day:string,left:boolean)=>`We are ending the trip watch. Your cover lasts through ${EN(day)}${left?", and then we pay back what you didn't use":''}.`,
  /** Of the day in `covered`. */
  given:(days:number)=>`That includes ${days} extra days for ${days>30?`${days/30} messages`:'a message'} we missed.`,
  refundLink:(price:string)=>`Get my ${price} back`,refundUntil:(day:string)=>`You can do this until ${EN(day)}. No call, no questions.`,refundLate:'The time for a full refund is over. If something went wrong, write to us.',
  refundTitle:'Get your money back',refundText:(price:string)=>`We send ${price} back to your card. Your cover ends at once: we stop checking your saved trips against your limits, and any earlier call is withdrawn. Official warnings go on for your next trip.`,refundGo:(price:string)=>`Yes, send my ${price} back`,keep:'Keep my plan',
  notes:'Messages',manage:'Your plan and receipts',
  seat:{lead:'We can write to you once when a place is free.',label:'Email address',send:'Write to me',wrong:'That is not an email address we can write to.',sent:'Look in your mail',sentText:'We sent you a link. Your address counts once you confirm it there.',
    mail:{subject:'Confirm: news about a free place',text:'You asked SkipperCast to write to you when a place is free. Open this link and tap the button to confirm:'},
    title:'News about a free place',ask:(address:string)=>`Shall we write to ${address} when a place is free?`,off:(address:string)=>`${address} is not confirmed for news about a free place, and it can't be confirmed now. You can remove it.`,on:(address:string)=>`We will write to ${address} when a place is free. Nothing else is sent.`},
};
export type PlanCopy=typeof en;
const es:PlanCopy={
  product:{founding:'Membresía fundadora de SkipperCast',pass:'Pase de SkipperCast'},
  late:price=>`No pudimos darte un lugar: tu pago llegó cuando ya se había liberado. No eres miembro, y tus ${price} completos van de regreso a tu tarjeta. Puede tardar de 5 a 10 días.`,
  of:{
    receipt:a=>`Ya estás cubierto. Pagaste ${a.price} una sola vez, y comparamos tus viajes guardados con tus límites hasta el ${ES(a.last)}, incluido. No se renueva nunca. Hasta el ${ES(a.refundUntil)} un botón en esta página te devuelve el precio completo.`,
    refused:a=>`Te devolvimos tus ${a.price} completos. ${a.refused==='exempt'?'Tu cuenta es de antes del 1 de enero de 2027, así que todo es gratis para ti hasta el 31 de diciembre de 2027. No tienes que pagar nada.':a.refused==='covered already'?'Ya tienes un plan, y otro no te daría nada más.':'Dejamos de vender planes.'} Puede tardar de 5 a 10 días en llegar a tu tarjeta.`,
    refund:a=>`Tu plan terminó, y tus ${a.price} van de regreso a tu tarjeta. Puede tardar de 5 a 10 días. Ya no comparamos tus viajes con tus límites.`,
    'service ended':a=>`La vigilancia de viajes terminó. ${a.back?`Te devolvemos ${a.back} a tu tarjeta por los días que no recibiste. Puede tardar de 5 a 10 días.`:'Tuviste todos los días que pagaste, así que no se devuelve dinero.'} Ya no comparamos tus viajes con tus límites.`,
    notice:a=>`Vamos a terminar la vigilancia de viajes. Comprobamos tus viajes hasta el ${ES(a.ends)}, incluido. ${a.left?`Después te devolvemos a tu tarjeta la parte de tus ${a.price} que no usaste.`:'Para entonces habrás tenido todos los días que pagaste, así que no se devuelve dinero.'} No tienes que hacer nada.`,
  },
  join:{founding:'Tu membresía fundadora',pass:'Tu pase'},
  consent:d=>[
    `Pagas ${d.price} una sola vez. Stripe cobra el pago; nosotros nunca vemos tu tarjeta.`,
    d.day?`Te cubre desde el pago hasta el ${ES(d.day)}, hasta la medianoche del Pacífico.`:`Te cubre desde el pago durante ${d.days} días, hasta la medianoche del Pacífico del último.`,
    'No se renueva nunca. No se cobra nada después.',
    'Comparamos hasta 20 viajes guardados de tu propio barco con los límites de viento, rachas y mar que tú pones, y te escribimos la tarde anterior, por la mañana y cuando empeora.',
    `Devolución: hasta el ${ES(d.refundUntil)}, o durante 30 días después de pagar si eso es más tarde, un botón te devuelve el precio completo. Tu cobertura termina con ello.`,
    'Podemos terminar el servicio antes de tiempo. En ese caso dejamos de vender, te avisamos 30 días antes y te devolvemos los días que no recibiste. Si fallan nuestros avisos o vence nuestro seguro, puede que tengamos que parar el mismo día.',
    'No evalúa la niebla, los viajes mar adentro o dentro de la bahía de San Luis, ni los viajes en kayak, desde la orilla, de buceo o en barco chárter.',
    'Es una ayuda para planear. Nunca decimos que un viaje es seguro. Tú decides, y consultas el NWS antes de salir.'],
  agree:'Lo leí y estoy de acuerdo.',
  before:'¿Tenías una cuenta de SkipperCast antes del 1 de enero de 2027?',beforeText:'Entonces no pagues: es gratis para ti durante 2027.',beforeLink:'Inicia sesión con tu llave de acceso',none:'No, no tenía cuenta antes de 2027.',
  pay:'Ir al pago',tick:'Marca las dos casillas para continuar. No se cobró nada.',changed:'La oferta cambió desde que abriste esta página. Léela otra vez. No se cobró nada.',back:'Volver',
  held:'Tu lugar está reservado',heldText:time=>`Lo guardamos hasta las ${time}. No se cobra nada hasta que pagues en la página de Stripe.`,stripe:'Pagar en la página de Stripe',
  later:'Inténtalo otra vez en una hora',laterText:'Ahora no podemos comunicarnos con Stripe. No se cobró nada, y un segundo intento no te cobrará dos veces.',
  notForYou:'No hay nada que comprar para ti',notForYouText:'Ya estás cubierto, o esta cuenta tiene un pago que sigue abierto.',
  cancelled:'No se cobró nada',cancelledText:'Volviste sin pagar. Puedes abrir otra vez la página de Stripe, o dejarlo.',again:'Volver a la oferta',
  title:'Tu plan',noPlan:'No tienes un plan. Un viaje guardado a la vez sigue recibiendo avisos oficiales, gratis.',checking:'Estamos confirmando tu pago',checkingText:'Suele tardar un minuto como máximo. Vuelve a cargar esta página. No se te cobra dos veces.',
  name:{founding:'Membresía fundadora',annual:'Plan anual',pass:'Pase'},
  closing:(day,back,ends)=>`Estás cubierto hasta el ${ES(day)}, incluido. Si cierras tu cuenta, eso termina enseguida: dejamos de comparar tus viajes con tus límites. ${back?`Te devolvemos tus ${back} a tu tarjeta. Puede tardar de 5 a 10 días.`:ends?`No se devuelve dinero si la cierras ahora. Si conservas tu cuenta, después del ${ES(ends)} te devolvemos los días que no usaste.`:'No se devuelve dinero: el plazo para una devolución completa terminó.'}`,
  closingHeld:(price,back)=>`Tu banco está revisando tu pago de ${price}. Si cierras tu cuenta ahora, tu plan termina para siempre, decida lo que decida el banco. ${back?`Si nos da la razón, te devolvemos tus ${price} a tu tarjeta.`:'Si nos da la razón, no se devuelve dinero.'}`,
  covered:day=>`Estás cubierto hasta el ${ES(day)}, incluido.`,receipt:'Recibo',paid:(price,day)=>`${price}, pagado una sola vez el ${ES(day)}`,never:'No se renueva nunca.',number:'Pedido',returned:price=>`${price} devueltos a tu tarjeta.`,disputed:'Tu banco está revisando este pago. Hasta que decida, no comparamos tus viajes con tus límites.',
  ends:(day,left)=>`Vamos a terminar la vigilancia de viajes. Tu cobertura dura hasta el ${ES(day)}, incluido${left?', y después te devolvemos lo que no usaste':''}.`,
  given:days=>`Eso incluye ${days} días más por ${days>30?`${days/30} mensajes`:'un mensaje'} que no te enviamos.`,
  refundLink:price=>`Quiero mis ${price} de vuelta`,refundUntil:day=>`Puedes hacerlo hasta el ${ES(day)}. Sin llamadas y sin preguntas.`,refundLate:'El plazo para una devolución completa terminó. Si algo salió mal, escríbenos.',
  refundTitle:'Recupera tu dinero',refundText:price=>`Devolvemos ${price} a tu tarjeta. Tu cobertura termina enseguida: dejamos de comparar tus viajes guardados con tus límites, y lo que te dijimos antes queda retirado. Los avisos oficiales siguen para tu próximo viaje.`,refundGo:price=>`Sí, devuélvanme mis ${price}`,keep:'Conservar mi plan',
  notes:'Mensajes',manage:'Tu plan y tus recibos',
  seat:{lead:'Podemos escribirte una vez cuando haya un lugar libre.',label:'Correo electrónico',send:'Escríbanme',wrong:'No podemos escribir a esa dirección de correo.',sent:'Revisa tu correo',sentText:'Te enviamos un enlace. Tu dirección cuenta cuando la confirmes ahí.',
    mail:{subject:'Confirma: noticias sobre un lugar libre',text:'Pediste a SkipperCast que te escriba cuando haya un lugar libre. Abre este enlace y toca el botón para confirmar:'},
    title:'Noticias sobre un lugar libre',ask:address=>`¿Te escribimos a ${address} cuando haya un lugar libre?`,off:address=>`${address} no está confirmada para recibir noticias sobre un lugar libre, y ahora no se puede confirmar. Puedes eliminarla.`,on:address=>`Te escribiremos a ${address} cuando haya un lugar libre. No enviamos nada más.`},
};
export const PLAN_COPY:Readonly<Record<'en'|'es',PlanCopy>>={en,es};
export const MESSAGES=PLAN_COPY;

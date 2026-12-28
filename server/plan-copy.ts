// The words around buying and ending a plan (K-12), in both languages. Only the server reads them. No price, no date and no number of places is here: they come from the
// setting (server/sale.ts) and from what was bought. What he agrees to before he pays is `agree` and `consent`: when a sentence of it changes, change VERSION too.
import type {PlanName} from './sale.ts';

export const VERSION='2027-02';
export type Stage='receipt'|'renewed'|'renewal refunded'|'refused'|'refund'|'service ended'|'notice';
/** `last`, `refundUntil`, `ends`: days, "YYYY-MM-DD". */
export interface About {plan:PlanName;price:string;last:string;/** Null: that day is over. */ refundUntil:string|null;refused:string|null;/** Null: no day that he bought was left. */ back:string|null;ends:string;/** Days that he bought are left after `ends`. */ left:boolean;/** An annual plan that renews: the day of the next charge. */ charge:string|null;/** Of a refund: the last day on which another payment of his still covers him, or null. */ until:string|null}
export interface Deal {plan:PlanName;price:string;/** The last day it covers, or its days. */ day:string|null;days:number|null;refundUntil:string;/** The box for the renewal, where he may tick it: the day of the next charge. */ charge:string|null}
const words=(locale:string)=>({long:(day:string)=>new Intl.DateTimeFormat(locale,{dateStyle:'long',timeZone:'UTC'}).format(Date.parse(day+'T12:00:00Z'))});
const EN=words('en-US').long,ES=words('es-US').long;

/** In a message: it names the day until which the button gives the money back. Once that day is over the message isn't sent with it (OVER in plans.ts). */
export const BUTTON={en:'a button on this page gives you',es:'un botón en esta página te devuelve'};
/** He stops the renewal while the payment for his next year is with Stripe: we can't call it back, only send it back. */
export const PAYING={en:'A payment for the next year is already with Stripe. It can still go through. If it does, we send all of it back to your card.',
  es:'Un pago del próximo año ya está en Stripe. Todavía puede hacerse. Si se hace, te lo devolvemos completo a tu tarjeta.'};/** On the page with the button, while such a payment is open: it can go through while he reads, and then it came before his cancel. What counts is when we have the cancel (cancelRenewal), not when he pressed. */
const WHILE={en:'A payment for the next year is already with Stripe. It can still go through. If that happens after your cancellation reaches us, we send all of it back to your card.',
  es:'Un pago del próximo año ya está en Stripe. Todavía puede hacerse. Si se hace después de que nos llegue tu cancelación, te lo devolvemos completo a tu tarjeta.'};
/** On the same page otherwise: a charge can begin while he reads it. */
const BEFORE={en:'After this we start no more charges. If one is already on its way when your cancellation reaches us, it can still go through. Then we send all of it back to your card.',
  es:'Después de esto no iniciamos más cobros. Si uno ya está en camino cuando nos llega tu cancelación, todavía puede hacerse. Entonces te lo devolvemos completo a tu tarjeta.'};
const en={
  product:{founding:'SkipperCast founding membership',annual:'SkipperCast annual plan',pass:'SkipperCast pass'},
  // Money that goes back: these words are written when that is decided. The billing module may send it later, so none of them says that it has left.
  late:(price:string)=>`We couldn't give you a place for this payment: it came after the place had been given back. It brings you no plan, and your full ${price} goes back to your card. It can take 5 to 10 days.`,
  of:{
    receipt:a=>a.plan==='annual'?`You're covered. You paid ${a.price}, and we check your saved trips against your limits through ${EN(a.last)}. ${a.charge?`It renews each year: the next charge is ${a.price} on ${EN(a.charge)} or soon after. We email you before it, and you can cancel on this page.`:'It ends then, and nothing more is charged.'}${a.refundUntil?` Until ${EN(a.refundUntil)} ${BUTTON.en} the full price back.`:''}`:`You're covered. You paid ${a.price} once, and we check your saved trips against your limits through ${EN(a.last)}. It never renews.${a.refundUntil?` Until ${EN(a.refundUntil)} ${BUTTON.en} the full price back.`:''}`,
    renewed:a=>`Your plan was renewed. You paid ${a.price}, and we check your saved trips against your limits through ${EN(a.last)}.${a.refundUntil?` Until ${EN(a.refundUntil)} ${BUTTON.en} this payment back in full.`:''}${a.charge?` The next charge is on ${EN(a.charge)} or soon after. You can cancel on this page.`:''}`,
    'renewal refunded':a=>`Your ${a.price} for the next year goes back to your card. It can take 5 to 10 days. Your plan doesn't renew any more${a.until?`, and we check your trips through ${EN(a.until)}`:''}.`,
    refused:a=>`We send your ${a.price} back in full. ${a.refused==='renewal over'?'It was for another year, and the renewal had already been stopped when the payment came. Nothing more is charged.':a.refused==='exempt'?'Your account is from before January 1, 2027, so everything is free for you through December 31, 2027. There is nothing to pay.':a.refused==='covered already'?'You already had a plan when the payment came, and a second one would have brought you nothing.':'We have stopped selling plans.'} It can take 5 to 10 days to reach your card.`,
    refund:a=>a.until?`Your ${a.price} goes back to your card. It can take 5 to 10 days. Your other payment still covers you: we check your trips through ${EN(a.until)}.`:`Your plan has ended, and your ${a.price} goes back to your card. It can take 5 to 10 days. We no longer check your trips against your limits.`,
    'service ended':a=>`The trip watch has ended. ${a.back?`We send ${a.back} back to your card for the days you didn't get. It can take 5 to 10 days.`:'You had all the days you paid for, so no money comes back.'} We no longer check your trips against your limits.`,
    notice:a=>`We are ending the trip watch. We check your trips through ${EN(a.ends)}. ${a.left?`After that day we send back the part of your ${a.price} that you didn't use, to your card.`:'You will have had all the days you paid for, so no money comes back.'} You don't have to do anything.`,
  } as Record<Stage,(a:About)=>string>,
  join:{founding:'Your founding membership',annual:'Your annual plan',pass:'Your pass'},
  /** What he agrees to, line by line. It is stored as it stood. */
  consent:(d:Deal):string[]=>[
    `You pay ${d.price} ${d.plan==='annual'?'for one year':'once'}. Stripe takes the payment; we never see your card.`,
    d.day?`It covers you from the payment through ${EN(d.day)}, to midnight Pacific.`:d.plan==='annual'?'It covers you from the payment for 12 months, to midnight Pacific on the last day.':`It covers you from the payment for ${d.days} days, to midnight Pacific on the last one.`,
    d.charge?'It ends after that year, and nothing is charged later, unless you tick the box for the renewal below. That is your choice.':'It never renews. Nothing is charged later.',
    'We check up to 20 saved trips of your own boat against the wind, gust and sea limits you set, and message you the evening before, in the morning, and when it gets worse.',
    `Refund: until ${EN(d.refundUntil)}, or for 30 days after you pay if that is later, a button gives you the full price back. Your cover ends with it.`,
    'We may end the service early. Then we stop selling, tell you 30 days before, and pay back the days you did not get. If our alerts fail or our insurance lapses we may have to stop the same day.',
    'It does not judge fog, trips offshore or inside San Luis Bay, or kayak, shore, dive and charter trips.',
    'It is a planning aid. We never say that a trip is safe. You decide, and you check NWS before you go.'],
  agree:'I have read this and agree to it.',
  /** The box, never ticked for him. With the consent it is stored as it stood, ticked or not. Stripe's page repeats it. */
  // The rule, and the day it gives today: the year begins with the payment, which may come after midnight, and a message we missed makes it 30 days longer. A charge waits while three
  // others are open, or the timer stands still; a reminder that his mail service refused is tried again until 15 days before (renewal.ts).
  renew:(price:string,day:string)=>`Renew my plan each year, until I cancel. You charge ${price} three days before the last day I have paid for, or in the days right after if something holds it up. It never comes earlier. If I pay today, that is ${EN(day)}. If my last day moves later, the charge moves with it. You email me 30 days before that day, with the day and the price. If the email can't be sent then, you try again. If it can't be sent by 15 days before, you charge nothing and my plan ends. I can cancel any time on the page of my plan, or with a link you send me by email.`,renewTitle:'Renewal, if you want it',
  before:'Did you have a SkipperCast account before January 1, 2027?',beforeText:"Then don't pay: it's free for you through 2027.",beforeLink:'Sign in with your passkey',none:'No, I had no account before 2027.',
  pay:'Go to payment',tick:'Tick both boxes to go on. Nothing was charged.',changed:'The offer has changed since you opened this page. Read it again. Nothing was charged.',back:'Back',
  held:'Your place is held',heldText:(time:string)=>`We hold it until ${time}. Nothing is charged until you pay on Stripe's page.`,stripe:"Pay on Stripe's page",
  later:'Try again in an hour',laterText:"We can't reach Stripe just now. Nothing was charged, and a second try won't charge you twice.",
  twice:'You sent this twice',twiceText:'Two of your forms came at the same moment. Go on with the other one, or send this one again. Nothing was charged.',
  notForYou:'There is nothing to buy for you',notForYouText:'You are covered already, or this account has a payment that is still open.',
  cancelled:'Nothing was charged',cancelledText:"You came back without paying. You can open Stripe's page again, or leave it.",again:'Go back to the offer',
  title:'Your plan',noPlan:'You have no plan. One saved trip at a time still carries official warnings, free.',checking:'Your payment is being confirmed',checkingText:'This takes a minute at most as a rule. Load this page again. You are not charged twice.',
  name:{founding:'Founding membership',annual:'Annual plan',pass:'Pass'} as Record<PlanName,string>,
  /** Before his account closes. What he says yes to; `back`: what the button would give him now, or null. */
  closing:(day:string,back:string|null,/** The service ends on this day, and waiting would bring money. */ends:string|null)=>`You're covered through ${EN(day)}. Closing your account ends that at once: we stop checking your trips against your limits. ${back?`We send your ${back} back to your card. It can take 5 to 10 days.`:ends?`No money comes back if you close it now. If you keep your account, we pay back the days you didn't use after ${EN(ends)}.`:'No money comes back: the time for a full refund is over.'}`,
  /** The same while a bank has the money of the plan. `back`: he is still in the time of the full refund. */
  closingHeld:(price:string,back:boolean)=>`Your bank is looking at your payment of ${price}. If you close your account now, your plan ends for good, whatever the bank decides. ${back?`If it decides for us, we send your ${price} back to your card.`:'If it decides for us, no money comes back.'}`,
  covered:(day:string)=>`You're covered through ${EN(day)}.`,receipt:'Receipt',paid:(price:string,day:string)=>`${price}, paid once on ${EN(day)}`,paidYear:(price:string,day:string)=>`${price}, paid on ${EN(day)}`,never:'It never renews.',number:'Order',returned:(price:string)=>`${price} goes back to your card.`,disputed:'Your bank is looking at this payment. Until it decides, your trips are not checked against your limits.',
  ends:(day:string,left:boolean)=>`We are ending the trip watch. Your cover lasts through ${EN(day)}${left?", and then we pay back what you didn't use":''}.`,
  /** Of the day in `covered`. */
  given:(days:number)=>`That includes ${days} extra days for ${days>30?`${days/30} messages`:'a message'} we missed.`,
  refundLink:(price:string)=>`Get my ${price} back`,refundUntil:(day:string)=>`You can do this until ${EN(day)}. No call, no questions.`,refundLate:'The time for a full refund is over. If something went wrong, write to us.',
  refundTitle:'Get your money back',refundText:(price:string)=>`We send ${price} back to your card. Your cover ends at once: we stop checking your saved trips against your limits, and any earlier call is withdrawn. Official warnings go on for your next trip.`,refundAhead:(price:string,/** Null: nothing covers him now. */last:string|null)=>`We send ${price} for the next year back to your card. Your plan then doesn't renew${last?`, and you stay covered through ${EN(last)}`:''}.`,refundGo:(price:string)=>`Yes, send my ${price} back`,keep:'Keep my plan',
  notes:'Messages',manage:'Your plan and receipts',
  renewal:{
    on:(price:string,day:string)=>`It renews. The next charge is ${price} on ${EN(day)} or soon after, and we email you before it.`,off:(paying:boolean)=>`It doesn't renew. ${paying?PAYING.en:'Nothing more is charged.'}`,paying:'The payment for your next year is under way.',
    cancel:'Cancel the renewal',cancelTitle:'Cancel the renewal',cancelText:(paying:boolean)=>`${paying?WHILE.en:BEFORE.en} You stay covered through the last day you have paid for.`,go:'Yes, cancel the renewal',
    nothing:'Nothing to cancel',nothingText:(paying:boolean)=>`No plan of yours renews. ${paying?PAYING.en:'Nothing more is charged.'}`,done:'The renewal is cancelled',doneText:(last:string|null,paying:boolean)=>`${paying?PAYING.en:'Nothing more is charged.'}${last?` You're covered through ${EN(last)}.`:''} We also send you a message that says so.`,
    lost:'Cancel without signing in',lostText:"If you can't sign in, give us the email address of your account. We send you a link that cancels the renewal.",send:'Send me the link',sent:'Look in your mail',sentText:'If this address belongs to a plan that renews, we send a link to it. It works for one day. If none comes in a few minutes, try again later.',noMail:"We can't send email just now. Nothing was changed.",
    dead:'This link no longer works',deadText:'Ask for a new one, or sign in and cancel on the page of your plan.',wrong:'That is not an email address we can write to.',
    subject:'Your SkipperCast plan renews soon',stop:'Cancel the renewal here. The link opens a page with a button:',linkSubject:'Cancel your SkipperCast renewal',linkText:'You asked for a link to cancel the renewal of your plan. It opens a page with a button, and it works for one day. If you did not ask for it, do nothing: your plan stays as it is.',
    reminder:(price:string,day:string,last:string,until:string)=>`Your plan renews. On ${EN(day)}, or in the days right after if something holds it up, we charge ${price} to your card for another year, through ${EN(until)}. If you don't want that, cancel before ${EN(day)}. You then stay covered through ${EN(last)}, and nothing is charged.`,
    moved:(day:string)=>`Your plan lasts longer than we wrote before, because we missed a message to you. So the charge comes later too: ${EN(day)} replaces the day we named before.`,
    triedAgain:(day:string)=>`Your card was declined for your next year. We try once more on ${EN(day)} or soon after, as long as you're covered.`,
    declined:(price:string,again:string,last:string)=>`Your card was declined for the ${price} of your next year. We try once more on ${EN(again)} or soon after, as long as you're covered, and then not again. You're covered through ${EN(last)}. After that day you can buy a plan again.`,
    over:{
      cancelled:(last,paying)=>`You cancelled the renewal. ${paying?PAYING.en:'Nothing more is charged.'}${last?` You're covered through ${EN(last)}.`:''}`,
      declined:last=>`Your card was declined, so your plan doesn't renew. We don't try again.${last?` You're covered through ${EN(last)}. After that day you can buy a plan again.`:' You can buy a plan again.'}`,
      'no card':last=>`We have no card for your next year, so your plan doesn't renew. Nothing is charged.${last?` You're covered through ${EN(last)}. After that day you can buy a plan again.`:' You can buy a plan again.'}`,
      'no reminder':last=>`We couldn't get our reminder of the renewal to your mail in time. So your plan doesn't renew, and nothing is charged.${last?` You're covered through ${EN(last)}. After that day you can buy a plan again.`:' You can buy a plan again.'}`,
      price:last=>`The price of our plan has changed, and you agreed to the old one. So your plan doesn't renew, and nothing is charged.${last?` You're covered through ${EN(last)}. After that day you can buy a plan again.`:' You can buy a plan again.'}`,
      'no answer':()=>"We couldn't find out whether your card was charged for the next year, so your plan has ended. If the payment did go through, all of it goes back to your card. You can buy a plan again.",
      'not charged':last=>`Your plan doesn't renew, and nothing was charged for another year.${last?` You're covered through ${EN(last)}. After that day you can buy a plan again.`:' You can buy a plan again.'}`,
      chargeback:(_last,paying)=>`Your bank asked for a payment of your plan back, so your plan doesn't renew any more. ${paying?PAYING.en:'Nothing more is charged.'}`,
    } as Record<'cancelled'|'declined'|'no card'|'no reminder'|'price'|'no answer'|'not charged'|'chargeback',(last:string|null,paying:boolean)=>string>,
    again:'Buy a plan again',againLater:(day:string)=>`You're covered through ${EN(day)}. You can buy a plan again after that day.`,againTrip:'We offer a plan for a saved trip. Save your next trip first, and the offer is there.',
  },
  seat:{lead:'We can write to you once when a place is free.',label:'Email address',send:'Write to me',wrong:'That is not an email address we can write to.',sent:'Look in your mail',sentText:'We send a link to this address. It counts once you confirm it there. If none comes in a few minutes, try again later.',
    mail:{subject:'Confirm: news about a free place',text:'You asked SkipperCast to write to you when a place is free. Open this link and tap the button to confirm:'},
    title:'News about a free place',ask:(address:string)=>`Shall we write to ${address} when a place is free?`,off:(address:string)=>`${address} is not confirmed for news about a free place, and it can't be confirmed now. You can remove it.`,on:(address:string)=>`We will write to ${address} when a place is free. Nothing else is sent.`},
};
export type PlanCopy=typeof en;
const es:PlanCopy={
  product:{founding:'Membresía fundadora de SkipperCast',annual:'Plan anual de SkipperCast',pass:'Pase de SkipperCast'},
  late:price=>`No pudimos darte un lugar con este pago: llegó cuando el lugar ya se había liberado. No te da ningún plan, y te devolvemos tus ${price} completos a tu tarjeta. Puede tardar de 5 a 10 días.`,
  of:{
    receipt:a=>a.plan==='annual'?`Ya estás cubierto. Pagaste ${a.price}, y comparamos tus viajes guardados con tus límites hasta el ${ES(a.last)}, incluido. ${a.charge?`Se renueva cada año: el próximo cobro es de ${a.price} el ${ES(a.charge)} o poco después. Te escribimos antes por correo, y puedes cancelar en esta página.`:'Entonces termina, y no se cobra nada más.'}${a.refundUntil?` Hasta el ${ES(a.refundUntil)} ${BUTTON.es} el precio completo.`:''}`:`Ya estás cubierto. Pagaste ${a.price} una sola vez, y comparamos tus viajes guardados con tus límites hasta el ${ES(a.last)}, incluido. No se renueva nunca.${a.refundUntil?` Hasta el ${ES(a.refundUntil)} ${BUTTON.es} el precio completo.`:''}`,
    renewed:a=>`Tu plan se renovó. Pagaste ${a.price}, y comparamos tus viajes guardados con tus límites hasta el ${ES(a.last)}, incluido.${a.refundUntil?` Hasta el ${ES(a.refundUntil)} ${BUTTON.es} este pago completo.`:''}${a.charge?` El próximo cobro es el ${ES(a.charge)} o poco después. Puedes cancelar en esta página.`:''}`,
    'renewal refunded':a=>`Te devolvemos a tu tarjeta tus ${a.price} del próximo año. Puede tardar de 5 a 10 días. Tu plan ya no se renueva${a.until?`, y comprobamos tus viajes hasta el ${ES(a.until)}, incluido`:''}.`,
    refused:a=>`Te devolvemos tus ${a.price} completos. ${a.refused==='renewal over'?'Eran por otro año, y la renovación ya se había detenido cuando llegó el pago. No se cobra nada más.':a.refused==='exempt'?'Tu cuenta es de antes del 1 de enero de 2027, así que todo es gratis para ti hasta el 31 de diciembre de 2027. No tienes que pagar nada.':a.refused==='covered already'?'Ya tenías un plan cuando llegó el pago, y otro no te habría dado nada más.':'Dejamos de vender planes.'} Puede tardar de 5 a 10 días en llegar a tu tarjeta.`,
    refund:a=>a.until?`Te devolvemos tus ${a.price} a tu tarjeta. Puede tardar de 5 a 10 días. Tu otro pago te sigue cubriendo: comprobamos tus viajes hasta el ${ES(a.until)}, incluido.`:`Tu plan terminó, y te devolvemos tus ${a.price} a tu tarjeta. Puede tardar de 5 a 10 días. Ya no comparamos tus viajes con tus límites.`,
    'service ended':a=>`La vigilancia de viajes terminó. ${a.back?`Te devolvemos ${a.back} a tu tarjeta por los días que no recibiste. Puede tardar de 5 a 10 días.`:'Tuviste todos los días que pagaste, así que no se devuelve dinero.'} Ya no comparamos tus viajes con tus límites.`,
    notice:a=>`Vamos a terminar la vigilancia de viajes. Comprobamos tus viajes hasta el ${ES(a.ends)}, incluido. ${a.left?`Después te devolvemos a tu tarjeta la parte de tus ${a.price} que no usaste.`:'Para entonces habrás tenido todos los días que pagaste, así que no se devuelve dinero.'} No tienes que hacer nada.`,
  },
  join:{founding:'Tu membresía fundadora',annual:'Tu plan anual',pass:'Tu pase'},
  consent:d=>[
    `Pagas ${d.price} ${d.plan==='annual'?'por un año':'una sola vez'}. Stripe cobra el pago; nosotros nunca vemos tu tarjeta.`,
    d.day?`Te cubre desde el pago hasta el ${ES(d.day)}, hasta la medianoche del Pacífico.`:d.plan==='annual'?'Te cubre desde el pago durante 12 meses, hasta la medianoche del Pacífico del último día.':`Te cubre desde el pago durante ${d.days} días, hasta la medianoche del Pacífico del último.`,
    d.charge?'Termina después de ese año y no se cobra nada más, a menos que marques abajo la casilla de la renovación. Tú decides.':'No se renueva nunca. No se cobra nada después.',
    'Comparamos hasta 20 viajes guardados de tu propio barco con los límites de viento, rachas y mar que tú pones, y te escribimos la tarde anterior, por la mañana y cuando empeora.',
    `Devolución: hasta el ${ES(d.refundUntil)}, o durante 30 días después de pagar si eso es más tarde, un botón te devuelve el precio completo. Tu cobertura termina con ello.`,
    'Podemos terminar el servicio antes de tiempo. En ese caso dejamos de vender, te avisamos 30 días antes y te devolvemos los días que no recibiste. Si fallan nuestros avisos o vence nuestro seguro, puede que tengamos que parar el mismo día.',
    'No evalúa la niebla, los viajes mar adentro o dentro de la bahía de San Luis, ni los viajes en kayak, desde la orilla, de buceo o en barco chárter.',
    'Es una ayuda para planear. Nunca decimos que un viaje es seguro. Tú decides, y consultas el NWS antes de salir.'],
  agree:'Lo leí y estoy de acuerdo.',
  renew:(price,day)=>`Renueven mi plan cada año, hasta que yo cancele. Me cobran ${price} tres días antes del último día que pagué, o en los días siguientes si algo lo retrasa. Nunca es antes. Si pago hoy, ese día es el ${ES(day)}. Si mi último día pasa a ser más tarde, el cobro también. Me envían un correo 30 días antes de ese día, con el día y el precio. Si entonces no se puede enviar, lo intentan de nuevo. Si no se puede enviar hasta 15 días antes, no me cobran nada y mi plan termina. Puedo cancelar cuando quiera en la página de mi plan, o con un enlace que me envían por correo.`,renewTitle:'La renovación, si la quieres',
  before:'¿Tenías una cuenta de SkipperCast antes del 1 de enero de 2027?',beforeText:'Entonces no pagues: es gratis para ti durante 2027.',beforeLink:'Inicia sesión con tu llave de acceso',none:'No, no tenía cuenta antes de 2027.',
  pay:'Ir al pago',tick:'Marca las dos casillas para continuar. No se cobró nada.',changed:'La oferta cambió desde que abriste esta página. Léela otra vez. No se cobró nada.',back:'Volver',
  held:'Tu lugar está reservado',heldText:time=>`Lo guardamos hasta las ${time}. No se cobra nada hasta que pagues en la página de Stripe.`,stripe:'Pagar en la página de Stripe',
  later:'Inténtalo otra vez en una hora',laterText:'Ahora no podemos comunicarnos con Stripe. No se cobró nada, y un segundo intento no te cobrará dos veces.',
  twice:'Lo enviaste dos veces',twiceText:'Dos de tus formularios llegaron al mismo tiempo. Sigue con el otro o envía este otra vez. No se cobró nada.',
  notForYou:'No hay nada que comprar para ti',notForYouText:'Ya estás cubierto, o esta cuenta tiene un pago que sigue abierto.',
  cancelled:'No se cobró nada',cancelledText:'Volviste sin pagar. Puedes abrir otra vez la página de Stripe, o dejarlo.',again:'Volver a la oferta',
  title:'Tu plan',noPlan:'No tienes un plan. Un viaje guardado a la vez sigue recibiendo avisos oficiales, gratis.',checking:'Estamos confirmando tu pago',checkingText:'Suele tardar un minuto como máximo. Vuelve a cargar esta página. No se te cobra dos veces.',
  name:{founding:'Membresía fundadora',annual:'Plan anual',pass:'Pase'},
  closing:(day,back,ends)=>`Estás cubierto hasta el ${ES(day)}, incluido. Si cierras tu cuenta, eso termina enseguida: dejamos de comparar tus viajes con tus límites. ${back?`Te devolvemos tus ${back} a tu tarjeta. Puede tardar de 5 a 10 días.`:ends?`No se devuelve dinero si la cierras ahora. Si conservas tu cuenta, después del ${ES(ends)} te devolvemos los días que no usaste.`:'No se devuelve dinero: el plazo para una devolución completa terminó.'}`,
  closingHeld:(price,back)=>`Tu banco está revisando tu pago de ${price}. Si cierras tu cuenta ahora, tu plan termina para siempre, decida lo que decida el banco. ${back?`Si nos da la razón, te devolvemos tus ${price} a tu tarjeta.`:'Si nos da la razón, no se devuelve dinero.'}`,
  covered:day=>`Estás cubierto hasta el ${ES(day)}, incluido.`,receipt:'Recibo',paid:(price,day)=>`${price}, pagado una sola vez el ${ES(day)}`,paidYear:(price,day)=>`${price}, pagado el ${ES(day)}`,never:'No se renueva nunca.',number:'Pedido',returned:price=>`Te devolvemos ${price} a tu tarjeta.`,disputed:'Tu banco está revisando este pago. Hasta que decida, no comparamos tus viajes con tus límites.',
  ends:(day,left)=>`Vamos a terminar la vigilancia de viajes. Tu cobertura dura hasta el ${ES(day)}, incluido${left?', y después te devolvemos lo que no usaste':''}.`,
  given:days=>`Eso incluye ${days} días más por ${days>30?`${days/30} mensajes`:'un mensaje'} que no te enviamos.`,
  refundLink:price=>`Quiero mis ${price} de vuelta`,refundUntil:day=>`Puedes hacerlo hasta el ${ES(day)}. Sin llamadas y sin preguntas.`,refundLate:'El plazo para una devolución completa terminó. Si algo salió mal, escríbenos.',
  refundTitle:'Recupera tu dinero',refundText:price=>`Devolvemos ${price} a tu tarjeta. Tu cobertura termina enseguida: dejamos de comparar tus viajes guardados con tus límites, y lo que te dijimos antes queda retirado. Los avisos oficiales siguen para tu próximo viaje.`,refundAhead:(price,last)=>`Devolvemos los ${price} del próximo año a tu tarjeta. Tu plan ya no se renueva${last?`, y sigues cubierto hasta el ${ES(last)}, incluido`:''}.`,refundGo:price=>`Sí, devuélvanme mis ${price}`,keep:'Conservar mi plan',
  notes:'Mensajes',manage:'Tu plan y tus recibos',
  renewal:{
    on:(price,day)=>`Se renueva. El próximo cobro es de ${price} el ${ES(day)} o poco después, y antes te escribimos por correo.`,off:paying=>`No se renueva. ${paying?PAYING.es:'No se cobra nada más.'}`,paying:'El pago de tu próximo año está en camino.',
    cancel:'Cancelar la renovación',cancelTitle:'Cancelar la renovación',cancelText:paying=>`${paying?WHILE.es:BEFORE.es} Sigues cubierto hasta el último día que pagaste.`,go:'Sí, cancelar la renovación',
    nothing:'No hay nada que cancelar',nothingText:paying=>`Ningún plan tuyo se renueva. ${paying?PAYING.es:'No se cobra nada más.'}`,done:'La renovación está cancelada',doneText:(last,paying)=>`${paying?PAYING.es:'No se cobra nada más.'}${last?` Estás cubierto hasta el ${ES(last)}, incluido.`:''} También te enviamos un mensaje que lo dice.`,
    lost:'Cancelar sin iniciar sesión',lostText:'Si no puedes iniciar sesión, danos la dirección de correo de tu cuenta. Te enviamos un enlace que cancela la renovación.',send:'Envíenme el enlace',sent:'Revisa tu correo',sentText:'Si esta dirección es de un plan que se renueva, le enviamos un enlace. Funciona durante un día. Si no llega en unos minutos, inténtalo más tarde.',noMail:'Ahora no podemos enviar correos. No se cambió nada.',
    dead:'Este enlace ya no funciona',deadText:'Pide uno nuevo, o inicia sesión y cancela en la página de tu plan.',wrong:'No podemos escribir a esa dirección de correo.',
    subject:'Tu plan de SkipperCast se renueva pronto',stop:'Cancela la renovación aquí. El enlace abre una página con un botón:',linkSubject:'Cancela la renovación de SkipperCast',linkText:'Pediste un enlace para cancelar la renovación de tu plan. Abre una página con un botón y funciona durante un día. Si no lo pediste, no hagas nada: tu plan sigue como está.',
    reminder:(price,day,last,until)=>`Tu plan se renueva. El ${ES(day)}, o en los días siguientes si algo lo retrasa, cobramos ${price} a tu tarjeta por otro año, hasta el ${ES(until)}, incluido. Si no lo quieres, cancela antes del ${ES(day)}. Entonces sigues cubierto hasta el ${ES(last)}, incluido, y no se cobra nada.`,
    moved:day=>`Tu plan dura más de lo que te escribimos antes, porque no te enviamos un mensaje que debíamos enviarte. Por eso el cobro también es más tarde: el ${ES(day)} reemplaza el día que te dijimos antes.`,
    triedAgain:day=>`Tu tarjeta rechazó el pago de tu próximo año. Lo intentamos una vez más el ${ES(day)} o poco después, mientras estés cubierto.`,
    declined:(price,again,last)=>`Tu tarjeta rechazó los ${price} de tu próximo año. Lo intentamos una vez más el ${ES(again)} o poco después, mientras estés cubierto, y después ya no. Estás cubierto hasta el ${ES(last)}, incluido. Después de ese día puedes volver a comprar un plan.`,
    over:{
      cancelled:(last,paying)=>`Cancelaste la renovación. ${paying?PAYING.es:'No se cobra nada más.'}${last?` Estás cubierto hasta el ${ES(last)}, incluido.`:''}`,
      declined:last=>`Tu tarjeta fue rechazada, así que tu plan no se renueva. No lo intentamos más.${last?` Estás cubierto hasta el ${ES(last)}, incluido. Después de ese día puedes volver a comprar un plan.`:' Puedes volver a comprar un plan.'}`,
      'no card':last=>`No tenemos una tarjeta para tu próximo año, así que tu plan no se renueva. No se cobra nada.${last?` Estás cubierto hasta el ${ES(last)}, incluido. Después de ese día puedes volver a comprar un plan.`:' Puedes volver a comprar un plan.'}`,
      'no reminder':last=>`Nuestro aviso de la renovación no llegó a tu correo a tiempo. Por eso tu plan no se renueva, y no se cobra nada.${last?` Estás cubierto hasta el ${ES(last)}, incluido. Después de ese día puedes volver a comprar un plan.`:' Puedes volver a comprar un plan.'}`,
      price:last=>`El precio de nuestro plan cambió, y tú aceptaste el anterior. Por eso tu plan no se renueva, y no se cobra nada.${last?` Estás cubierto hasta el ${ES(last)}, incluido. Después de ese día puedes volver a comprar un plan.`:' Puedes volver a comprar un plan.'}`,
      'no answer':()=>'No pudimos saber si se cobró tu próximo año a tu tarjeta, así que tu plan terminó. Si el pago sí se hizo, se devuelve completo a tu tarjeta. Puedes volver a comprar un plan.',
      'not charged':last=>`Tu plan no se renueva, y no se cobró nada por otro año.${last?` Estás cubierto hasta el ${ES(last)}, incluido. Después de ese día puedes volver a comprar un plan.`:' Puedes volver a comprar un plan.'}`,
      chargeback:(_last,paying)=>`Tu banco pidió la devolución de un pago de tu plan, así que tu plan ya no se renueva. ${paying?PAYING.es:'No se cobra nada más.'}`,
    },
    again:'Volver a comprar un plan',againLater:day=>`Estás cubierto hasta el ${ES(day)}, incluido. Después de ese día puedes volver a comprar un plan.`,againTrip:'Ofrecemos un plan para un viaje guardado. Guarda primero tu próximo viaje, y ahí está la oferta.',
  },
  seat:{lead:'Podemos escribirte una vez cuando haya un lugar libre.',label:'Correo electrónico',send:'Escríbanme',wrong:'No podemos escribir a esa dirección de correo.',sent:'Revisa tu correo',sentText:'Enviamos un enlace a esta dirección. Cuenta cuando la confirmes ahí. Si no llega en unos minutos, inténtalo más tarde.',
    mail:{subject:'Confirma: noticias sobre un lugar libre',text:'Pediste a SkipperCast que te escriba cuando haya un lugar libre. Abre este enlace y toca el botón para confirmar:'},
    title:'Noticias sobre un lugar libre',ask:address=>`¿Te escribimos a ${address} cuando haya un lugar libre?`,off:address=>`${address} no está confirmada para recibir noticias sobre un lugar libre, y ahora no se puede confirmar. Puedes eliminarla.`,on:address=>`Te escribiremos a ${address} cuando haya un lugar libre. No enviamos nada más.`},
};
export const PLAN_COPY:Readonly<Record<'en'|'es',PlanCopy>>={en,es};
export const MESSAGES=PLAN_COPY;

// The words of email sign-in in the account panel (dist/account.js) and of the terms tick and a trip's deletion in the saved-trip sheet (web/app/TripAlerts.tsx),
// in both languages (K-09). Apart from the catalogue, because its English ships with the first page load and these don't have to. The terms
// themselves are web/trip-page-terms.ts.
//
// Erasable syntax only: Node tests import this file by type stripping.
const en = {
  panel: {
    label: 'Email address',
    out: 'There is no password. The map and forecasts stay free without an account.',
    intro: "Get a link by email. If you're new, using it makes your account.",
    button: 'Email me a link',
    sending: 'Sending…',
    sent: 'Check your email. If the address is right, a link is on its way. It works once, for 15 minutes. Nothing there? Look in spam, or try again in 15 minutes.',
    bad: 'Check the email address and try again.',
    many: 'Too many requests. Wait 15 minutes and try again.',
    failed: "We couldn't send that. Try again in a minute.",
    or: 'Or use a passkey',
    head: 'Email address',
    askTitle: 'Add your email?',
    ask: "You're signed in. With an email address you can also sign in on a phone or browser that doesn't have your passkey.",
    later: 'Not now',
    none: 'No address yet. Add one to sign in without your passkey too.',
    has: (address: string) => `You can sign in with ${address}.`,
    change: 'To change it, enter the new address. It counts once you use its link.',
    addButton: 'Email me a link to this address',
    kept: 'Two records stay, under a random number and without your name or address. What we told you about each trip we checked, if you saved or changed it after accepting the terms, stays for four years after the trip. That you accepted the terms, and when, stays for four years from today. After an accident we may keep these, and our record of any trip, for longer.',
  },
  /** Asked before a trip is deleted whose record stays (server/records.ts). */
  record: {
    ask: 'Delete this trip from your list?',
    stays: 'Our record of what we told you about it stays for four years after the trip, or as long as needed after an accident.',
  },
  terms: {
    head: 'Accept the terms first',
    why: 'Tick the box once to save trips and to see how a trip compares with your limits. Trips you saved before are still watched, and warnings still reach you.',
    button: 'Accept',
    first: 'Tick the box under "Accept the terms first", then save the trip.',
    tick: 'Tick the box first.',
    done: 'Thank you. You can save trips now.',
    changed: 'The terms have changed. Reload this page to read them.',
    failed: "We couldn't store that. Try again in a minute.",
    result: 'Tick the terms to see how this trip compares with your limits',
  },
};
export type EmailCopy = typeof en;
const es: EmailCopy = {
  panel: {
    label: 'Correo electrónico',
    out: 'No hay contraseña. El mapa y los pronósticos siguen siendo gratuitos sin una cuenta.',
    intro: 'Recibe un enlace por correo. Si es tu primera vez, al usarlo se crea tu cuenta.',
    button: 'Enviarme un enlace',
    sending: 'Enviando…',
    sent: 'Revisa tu correo. Si la dirección es correcta, el enlace va en camino. Funciona una sola vez, durante 15 minutos. ¿No llega? Mira en el correo no deseado o inténtalo otra vez en 15 minutos.',
    bad: 'Revisa la dirección de correo e inténtalo otra vez.',
    many: 'Demasiadas solicitudes. Espera 15 minutos e inténtalo otra vez.',
    failed: 'No pudimos enviarlo. Inténtalo otra vez en un minuto.',
    or: 'O usa una clave de acceso',
    head: 'Dirección de correo',
    askTitle: '¿Agregar tu correo?',
    ask: 'Tienes la sesión iniciada. Con una dirección de correo también puedes iniciar sesión en un teléfono o navegador que no tenga tu clave de acceso.',
    later: 'Ahora no',
    none: 'Todavía no hay dirección. Agrega una para iniciar sesión también sin tu clave de acceso.',
    has: address => `Puedes iniciar sesión con ${address}.`,
    change: 'Para cambiarla, escribe la dirección nueva. Cuenta cuando uses su enlace.',
    addButton: 'Enviarme un enlace a esta dirección',
    kept: 'Quedan dos registros, con un número al azar y sin tu nombre ni tu dirección. Lo que te dijimos de cada viaje que revisamos, si lo guardaste o cambiaste después de aceptar los términos, queda guardado cuatro años después del viaje. Que aceptaste los términos, y cuándo, queda guardado cuatro años desde hoy. Después de un accidente podemos guardar estos registros, y el de cualquier viaje, más tiempo.',
  },
  record: {
    ask: '¿Eliminar este viaje de tu lista?',
    stays: 'Nuestro registro de lo que te dijimos sobre él queda guardado cuatro años después del viaje, o el tiempo que haga falta tras un accidente.',
  },
  terms: {
    head: 'Acepta primero los términos',
    why: 'Marca la casilla una vez para guardar viajes y ver cómo se compara un viaje con tus límites. Los viajes que ya guardaste se siguen vigilando y los avisos te siguen llegando.',
    button: 'Aceptar',
    first: 'Marca la casilla de "Acepta primero los términos" y luego guarda el viaje.',
    tick: 'Primero marca la casilla.',
    done: 'Gracias. Ya puedes guardar viajes.',
    changed: 'Los términos han cambiado. Recarga esta página para leerlos.',
    failed: 'No pudimos guardarlo. Inténtalo otra vez en un minuto.',
    result: 'Marca la casilla de los términos para ver cómo se compara este viaje con tus límites',
  },
};
export const EMAIL_COPY: Readonly<Record<'en' | 'es', EmailCopy>> = {en, es};

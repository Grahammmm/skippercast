// The words of the email sign-in letter and of the pages behind its link (K-09, server/email-sign-in.ts and server/email-sign-in-view.ts),
// in both languages. Only the server reads them; the app's own words are web/account-email-copy.ts.
//
// Erasable syntax only: Node tests import this file by type stripping.
const en = {
  skip: 'Skip to content', home: 'Open SkipperCast',
  mail: {
    subject: 'Your SkipperCast sign-in link',
    text: 'Open this link and tap the button to sign in to SkipperCast:',
    button: 'Sign in to SkipperCast',
    addSubject: 'Add this address to your SkipperCast account',
    addText: 'Open this link in the browser where you are signed in to SkipperCast, and tap the button to add this address to your account:',
    addButton: 'Add this address',
    life: 'The link works once, for 15 minutes.',
    ignore: "If you didn't ask for this, ignore this email. Nothing happens unless the button is tapped.",
  },
  signIn: {
    title: 'Sign in to SkipperCast',
    text: (address: string) => `Tap the button to sign in as ${address}. If you're new here, this makes your account.`,
    button: 'Sign in',
    browser: 'This signs you in on this browser only. To use another browser, copy the link from the email and open it there before you tap.',
    ask: "Didn't ask for this? Close this page. Nothing has happened.",
  },
  add: {
    title: 'Add this address to your account?',
    text: (address: string) => `Tap the button and you can sign in with ${address} as well as with your passkey.`,
    button: 'Add this address',
  },
  elsewhere: {
    title: 'Open this link where you are signed in',
    text: 'This link adds an address to an account. It only works in the browser that is signed in to SkipperCast with that account. Copy the link from the email and open it there. It still works for the rest of its 15 minutes.',
  },
  dead: {
    title: "This link doesn't work",
    text: 'It may be older than 15 minutes, used already, or not usable for this account. Nothing was changed.',
    again: 'Ask for a new link',
    keeps: 'Were you adding an address, and does this keep happening? Your passkey still works. You can also sign out and use "Email me a link" with that address.',
  },
  done: {title: "You're signed in", text: 'You are signed in on this browser for 30 days.', inApp: 'Did the link open inside another app, such as Facebook or your mail? Then you are signed in there only. For Safari or Chrome, ask for a link there.'},
  added: {title: 'The address is added', text: 'You can now sign in with this address or with your passkey.'},
  noCookie: {title: "This browser didn't keep you signed in", text: 'It may be blocking cookies, or this page was opened on its own. Allow cookies for this site or use another browser, then ask for a new link.'},
  refused: {title: 'Nothing was changed', text: 'That request did not come from this page. Open the link from the email again and tap the button.'},
  failed: {title: 'Something went wrong', text: "We couldn't do that just now. Try again in a minute, or ask for a new link."},
};
export type LinkCopy = typeof en;
const es: LinkCopy = {
  skip: 'Ir al contenido', home: 'Abrir SkipperCast',
  mail: {
    subject: 'Tu enlace para iniciar sesión en SkipperCast',
    text: 'Abre este enlace y toca el botón para iniciar sesión en SkipperCast:',
    button: 'Iniciar sesión en SkipperCast',
    addSubject: 'Agrega esta dirección a tu cuenta de SkipperCast',
    addText: 'Abre este enlace en el navegador donde tienes la sesión iniciada en SkipperCast y toca el botón para agregar esta dirección a tu cuenta:',
    addButton: 'Agregar esta dirección',
    life: 'El enlace funciona una sola vez, durante 15 minutos.',
    ignore: 'Si no lo pediste, ignora este correo. No pasa nada si nadie toca el botón.',
  },
  signIn: {
    title: 'Inicia sesión en SkipperCast',
    text: address => `Toca el botón para iniciar sesión como ${address}. Si es tu primera vez, se crea tu cuenta.`,
    button: 'Iniciar sesión',
    browser: 'La sesión se inicia solo en este navegador. Para usar otro, copia el enlace del correo y ábrelo allí antes de tocar.',
    ask: '¿No lo pediste? Cierra esta página. No ha pasado nada.',
  },
  add: {
    title: '¿Agregar esta dirección a tu cuenta?',
    text: address => `Toca el botón y podrás iniciar sesión con ${address}, además de con tu clave de acceso.`,
    button: 'Agregar esta dirección',
  },
  elsewhere: {
    title: 'Abre este enlace donde tienes la sesión iniciada',
    text: 'Este enlace agrega una dirección a una cuenta. Solo funciona en el navegador que tiene la sesión iniciada en SkipperCast con esa cuenta. Copia el enlace del correo y ábrelo allí. Sigue funcionando hasta que pasen sus 15 minutos.',
  },
  dead: {
    title: 'Este enlace no funciona',
    text: 'Puede tener más de 15 minutos, haberse usado ya o no servir para esta cuenta. No se cambió nada.',
    again: 'Pedir un enlace nuevo',
    keeps: '¿Estabas agregando una dirección y sigue pasando? Tu clave de acceso funciona igual. También puedes cerrar la sesión y usar "Enviarme un enlace" con esa dirección.',
  },
  done: {title: 'Sesión iniciada', text: 'Tienes la sesión iniciada en este navegador durante 30 días.', inApp: '¿El enlace se abrió dentro de otra aplicación, como Facebook o tu correo? Entonces la sesión está iniciada solo allí. Para Safari o Chrome, pide un enlace desde allí.'},
  added: {title: 'Dirección agregada', text: 'Ya puedes iniciar sesión con esta dirección o con tu clave de acceso.'},
  noCookie: {title: 'Este navegador no guardó tu sesión', text: 'Puede estar bloqueando las cookies, o esta página se abrió por separado. Permite las cookies de este sitio o usa otro navegador, y pide un enlace nuevo.'},
  refused: {title: 'No se cambió nada', text: 'Esa solicitud no vino de esta página. Abre otra vez el enlace del correo y toca el botón.'},
  failed: {title: 'Algo salió mal', text: 'No pudimos hacerlo ahora. Inténtalo de nuevo en un minuto o pide un enlace nuevo.'},
};
export const LINK_COPY: Readonly<Record<'en' | 'es', LinkCopy>> = {en, es};

// The same version is shown and checked by the Worker. This wording is
// private and stays disabled pending the owner's privacy and licence review.
export const wording={
  version:'catch-2026-12-21-v2',
  own:'I took this photo, it belongs to me and no people are shown.',
  adult:'I’m 18 or older.',
  agreed:'I give SkipperCast permission to feature this photo on its social accounts.',
  license:'You keep ownership. SkipperCast may store, copy, crop, resize, caption and post this photo worldwide to promote SkipperCast, without payment. This permission is non-exclusive. Social platforms may host and display the post.',
  remove:'We remove location metadata. To have the photo taken down any time, email hello@skippercast.com with the submission number below. We can’t remove copies other people share.',
  eligible:'First time sending this photo. No people are shown. I checked size, bag, season and location. This was a legal catch outside protected waters.'
};

// Shown before the first AI message or photo. The label is the draft in the
// legal launch checklist (v7, appendix A1) and waits for the owner's approval.
// Change a version whenever the label or a key term changes.
export const agreement={
  version:'agree-2026-12-21-v1',
  terms:'terms-v7-draft',
  before:'I’m 18 or older and I agree to the ',
  after:', including individual arbitration with a 30-day opt-out, the class action waiver, and the liability limits and release.',
  confirmed:'You can opt out of arbitration within 30 days by emailing hello@skippercast.com with this reference (Terms section 21.11).'
};

export function validCredit(value){
  return typeof value==='string' && value.length<=31 && value===value.normalize('NFC') &&
    (value==='' || /^@[\w](?:[\w.]{0,28}[\w])?$/.test(value) && !value.includes('..') ||
      /^\p{L}+(?:[’'-]\p{L}+)?$/u.test(value));
}

import { fromBase64Url, type Setup } from "./format";
import { displayPinCode, matchesResetCode, newPhoneCode, pinResetCode } from "./pinResetCode";
import { makePin, type Pin } from "./storage";
import { click, errorSlot, escape, handleSubmit, message, onLeaveScreen, pinField, show } from "./view";

export function showPinRecovery(setup: Setup, back: () => void,
  save: (pin: Pin, active: () => boolean) => Promise<void>) {
  let code = newPhoneCode();
  let tries = 0;
  show(`<h1>Forgot Teacher PIN?</h1><p><strong>${escape(setup.label)}</strong></p>
    <p>Phone code: <strong id="phone-code">${displayPinCode(code)}</strong></p>
    <p>Your teacher opens Ednovera &rarr; Attendance &rarr; Secretary's phone &rarr; Forgot the Teacher PIN? &rarr; types this phone code &rarr; then enters the reset code here.</p>
    <p>Needs Ednovera 2.1.18 or newer. Your saved days stay on this phone.</p>
    <form class="stack"><label>Reset code<input name="reset" maxlength="20" required
      autocapitalize="characters" spellcheck="false" autocomplete="off"></label>
      ${errorSlot}<button class="primary" type="submit">Check reset code</button>
      <button type="button" id="cancel">Back</button></form>`);
  const codeText = document.getElementById("phone-code")!;
  const resetField = document.querySelector<HTMLInputElement>('input[name="reset"]')!;
  onLeaveScreen(() => {
    code = "";
    codeText.textContent = "";
    resetField.value = "";
  });
  click("cancel", back);
  handleSubmit(async values => {
    if (!code) return;
    if (matchesResetCode(String(values.get("reset")), pinResetCode(fromBase64Url(setup.key), setup.linkId, code))) {
      code = "";
      return choosePin();
    }
    const warning = "That reset code doesn't match. Check that Ednovera shows " + setup.label + ", then try again.";
    if (++tries !== 5) return message(warning);
    tries = 0;
    const previous = code;
    do { code = newPhoneCode(); } while (code === previous);
    document.getElementById("phone-code")!.textContent = displayPinCode(code);
    const field = document.querySelector<HTMLInputElement>('input[name="reset"]')!;
    field.value = "";
    field.focus();
    message(warning + " A new phone code was made. Ask your teacher for a new reset code.");
  });

  function choosePin() {
    let active = true;
    show(`<h1>Choose a new Teacher PIN</h1><p>${escape(setup.label)}</p><p>Only your teacher should enter this.</p>
      <form class="stack">${pinField("New 4-digit PIN", "pin")}${pinField("Repeat PIN", "repeat")}
        ${errorSlot}<button class="primary" type="submit">Save new PIN</button>
        <button type="button" id="cancel">Back</button></form>`);
    const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="pin"], input[name="repeat"]'));
    onLeaveScreen(() => {
      active = false;
      for (const input of inputs) input.value = "";
    });
    click("cancel", back);
    handleSubmit(async values => {
      const pin = String(values.get("pin"));
      if (!active) return;
      if (!/^\d{4}$/.test(pin) || pin !== values.get("repeat")) return message("Enter the same four digits in both boxes.");
      const next = await makePin(pin);
      if (active) await save(next, () => active);
    });
  }
}

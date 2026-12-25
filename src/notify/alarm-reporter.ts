// Stelt de iMessage-verslagen samen uit de gebeurtenissen van de plugin:
// alarm (met zone en wie in-/uitschakelde), storing, en optioneel elke
// in-/uitschakeling.

import { Logger } from 'homebridge';
import { IMessageSender } from './imessage';

export interface ReporterOptions {
  onAlarm:     boolean;  // verslag bij inbraak-/brandalarm + uitschakeling
  onFault:     boolean;  // melding bij storing (Storing-melder aan/uit)
  onArmDisarm: boolean;  // melding bij elke in-/uitschakeling
}

const tijd = (d: Date) => d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });

function duurTekst(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} seconden`;
  return `${Math.round(s / 60)} minuten`;
}

// Voedingsstoringen die het paneel zelf bij naam meldt
export type PowerCause = 'battery' | 'mains';

export class AlarmReporter {
  private lastArm?:    { name: string; time: Date };
  private lastDisarm?: { name: string; time: Date };
  private session?:    { start: Date; type: 'fire' | 'intrusion'; zones: string[] };
  private lastClearedAt = 0;
  private resetRequiredNotified = false;
  private readonly openPower = new Set<PowerCause>(); // gemeld, nog geen herstel
  private readonly lastPower = new Map<PowerCause, { restored: boolean; at: number }>();
  private powerResumedAt?: number;         // open storing overgenomen na een herstart
  private faultCoveredByPower = false;     // algemene storing hoort bij accu/netspanning

  constructor(
    private readonly log: Logger,
    private readonly sender: IMessageSender,
    private readonly recipients: string[],
    private readonly opts: ReporterOptions,
  ) {}

  // Zone meldt alarm terwijl het systeem ingeschakeld is.
  onZoneAlarm(zoneName: string, type: 'fire' | 'intrusion'): void {
    if (!this.opts.onAlarm) return;
    const now = new Date();

    // Al een lopend alarm → alleen nieuwe zones kort namelden
    if (this.session) {
      if (!this.session.zones.includes(zoneName)) {
        this.session.zones.push(zoneName);
        this.stuur(`🚨 Ook alarm in zone: ${zoneName} (${tijd(now)})`);
      }
      return;
    }

    this.session = { start: now, type, zones: [zoneName] };
    const kop = type === 'fire' ? '🔥 BRANDALARM' : '🚨 INBRAAKALARM';
    const regels = [kop, `Zone: ${zoneName}`, `Tijd: ${tijd(now)}`];
    if (this.lastArm) {
      regels.push(`Ingeschakeld door: ${this.lastArm.name} (${tijd(this.lastArm.time)})`);
    }
    this.stuur(regels.join('\n'));
  }

  // Systeem uitgeschakeld terwijl een alarm actief was → samenvattend verslag.
  onAlarmCleared(): void {
    const session = this.session;
    this.session = undefined;
    this.lastClearedAt = Date.now();
    if (!session || !this.opts.onAlarm) return;
    const now = new Date();

    // De naam van wie uitschakelde (OP-event) komt vlak ná de statuswissel
    // binnen — even wachten zodat het verslag compleet is.
    setTimeout(() => {
      const recent = this.lastDisarm && (Date.now() - this.lastDisarm.time.getTime()) < 15_000;
      const door   = recent ? ` door ${this.lastDisarm!.name}` : '';
      this.stuur([
        `✅ Alarm uitgeschakeld${door}`,
        `Tijd: ${tijd(now)} (${duurTekst(now.getTime() - session.start.getTime())} na het alarm)`,
        `Oorzaak: ${session.zones.join(', ')}`,
      ].join('\n'));
    }, 3000);
  }

  // Gebruiker schakelt in of uit (CL/OP-event met gebruikersnummer).
  onUserEvent(name: string, armed: boolean): void {
    const now = new Date();
    if (armed) this.lastArm    = { name, time: now };
    else       this.lastDisarm = { name, time: now };

    if (!this.opts.onArmDisarm) return;
    // Na een alarm dekt het alarm-verslag de uitschakeling al
    if (!armed && (this.session || Date.now() - this.lastClearedAt < 15_000)) return;
    this.stuur(armed
      ? `🔒 Alarm ingeschakeld door ${name} (${tijd(now)})`
      : `🔓 Alarm uitgeschakeld door ${name} (${tijd(now)})`);
  }

  // Eenmalig testbericht (via markerbestand in de Homebridge-map).
  sendTest(): void {
    this.stuur(`✉️ Testbericht van homebridge-galaxy-flex (${tijd(new Date())})\nAls je dit leest werkt de iMessage-koppeling.`);
  }

  // Het paneel accepteerde de RESET na uitschakelen vanuit HomeKit niet.
  onPanelResetFailed(): void {
    if (!this.opts.onAlarm) return;
    this.stuur([
      '⚠️ Paneel wacht nog op reset',
      'De reset vanuit HomeKit is niet geaccepteerd. Voer je code in op het bediendeel.',
      `Tijd: ${tijd(new Date())}`,
    ].join('\n'));
  }

  // Paneel is opnieuw opgestart (SIA RR, "GEH. OK" — zoals op 27-10-2026).
  onPanelRestart(): void {
    if (!this.opts.onFault) return;
    this.stuur([
      '⚠️ STORING alarmsysteem',
      'Het paneel is opnieuw opgestart (spontane herstart of spanningsonderbreking). Mogelijk volgt een korte sirenepuls en vraagt het bediendeel om een reset.',
      'Gebeurt dit vaker: laat accu en voeding controleren.',
      `Tijd: ${tijd(new Date())}`,
    ].join('\n'));
  }

  // Communicatiestoring gemeld/hersteld door het paneel (SIA YC/YK).
  onPanelComms(restored: boolean, detail: string): void {
    if (!this.opts.onFault) return;
    const now = tijd(new Date());
    this.stuur(restored
      ? `✅ Communicatiestoring opgeheven (${detail}, ${now})`
      : `⚠️ STORING alarmsysteem\nHet paneel meldt een communicatiestoring: ${detail}\nTijd: ${now}`);
  }

  // Accu-/netstoring stond al open vóór een herstart van de plugin en is toen gemeld.
  resumePowerFaults(causes: PowerCause[]): void {
    const at = Date.now();
    this.powerResumedAt = at;
    for (const cause of causes) {
      this.openPower.add(cause);
      this.lastPower.set(cause, { restored: false, at });
    }
  }

  // Accu (SIA YT/YR, "+ACCU CENT") of netspanning (AT/AR) gestoord/hersteld.
  // Het paneel stuurt hetzelfde event soms dubbel → binnen een minuut één bericht.
  onPanelPower(cause: PowerCause, restored: boolean, detail: string): void {
    const at = Date.now();
    const last = this.lastPower.get(cause);
    const dubbel = last !== undefined && last.restored === restored && at - last.at < 60_000;
    this.lastPower.set(cause, { restored, at });
    if (restored) this.openPower.delete(cause);
    else          this.openPower.add(cause);
    if (dubbel || !this.opts.onFault) return;

    const now = tijd(new Date(at));
    if (cause === 'mains') {
      this.stuur(restored
        ? `✅ Netspanning alarmsysteem hersteld (${detail}, ${now})`
        : [
          '⚠️ STORING alarmsysteem: netspanning uitgevallen',
          `Het paneel meldt uitval van de netspanning (${detail}) en draait nu op de noodaccu.`,
          ...(this.openPower.has('battery') ? ['Let op: er staat ook een accustoring open, het alarm kan uitvallen.'] : []),
          `Tijd: ${now}`,
        ].join('\n'));
      return;
    }
    const naam = /CENT/i.test(detail) ? 'Accustoring centrale' : 'Accustoring';
    this.stuur(restored
      ? `✅ ${naam} opgeheven (${detail}, ${now})`
      : [
        `⚠️ STORING alarmsysteem: ${naam.toLowerCase()}`,
        `Het paneel meldt een probleem met de noodaccu (${detail}). Bij stroomuitval kun je niet op de accu rekenen.`,
        'Laat de accu controleren en zo nodig vervangen.',
        `Tijd: ${now}`,
      ].join('\n'));
  }

  // Paneel wacht al een tijd op een handmatige reset ("reset gevraagd" op het
  // bediendeel) zonder dat er een alarm of HomeKit-uitschakeling aan voorafging.
  onPanelResetRequired(): void {
    if (!this.opts.onFault) return;
    this.resetRequiredNotified = true;
    this.stuur([
      '⚠️ Paneel wacht op reset',
      'Op het bediendeel staat "reset gevraagd". Voer je code in op het bediendeel, of schakel het alarm in de Home-app nogmaals uit.',
      `Tijd: ${tijd(new Date())}`,
    ].join('\n'));
  }

  // Reset alsnog uitgevoerd — alleen melden als we eerst om een reset vroegen.
  onPanelResetDone(): void {
    if (!this.resetRequiredNotified) return;
    this.resetRequiredNotified = false;
    this.stuur(`✅ Paneel-reset uitgevoerd (${tijd(new Date())})`);
  }

  // Storing-melder aan/uit.
  onFault(active: boolean): void {
    if (!this.opts.onFault) return;
    const now = new Date();

    if (active) {
      // Net een accu-/netstoring gemeld → dit is dezelfde storing, geen tweede bericht.
      // Na een herstart komt de alarmvlag pas binnen zodra de module weer verbonden is.
      const t      = now.getTime();
      const hervat = this.powerResumedAt !== undefined && t - this.powerResumedAt < 120_000;
      this.faultCoveredByPower = [...this.openPower].some(c => hervat || t - this.lastPower.get(c)!.at < 15_000);
      if (this.faultCoveredByPower) return;
      this.stuur(`⚠️ STORING alarmsysteem\nHet paneel meldt een storing zonder zone-alarm. De oorzaak is niet doorgegeven (bijvoorbeeld sabotage, communicatie, accu of netspanning); kijk op het bediendeel.\nTijd: ${tijd(now)}`);
      return;
    }

    // De alarmvlag verdwijnt ook bij uitschakelen; accu/netspanning zijn pas in orde na YR/AR.
    const covered = this.faultCoveredByPower;
    this.faultCoveredByPower = false;
    if (covered) {
      if (this.openPower.size > 0) {
        const open = [...this.openPower].map(c => c === 'mains' ? 'netspanning' : 'accu').join(' en ');
        this.stuur(`ℹ️ Storingsvlag gewist (${tijd(now)}), maar nog geen herstel gemeld van: ${open}.`);
      }
      return; // na een YR/AR is het herstelbericht al verstuurd
    }
    this.stuur(`✅ Storing alarmsysteem opgeheven (${tijd(now)})`);
  }

  private stuur(tekst: string): void {
    this.log.info(`iMessage: "${tekst.split('\n')[0]}" → ${this.recipients.length} ontvanger${this.recipients.length !== 1 ? 's' : ''}`);
    this.sender.send(this.recipients, tekst);
  }
}

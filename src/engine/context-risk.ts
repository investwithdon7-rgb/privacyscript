/**
 * Context that can identify someone in a letter, report or note without a
 * name: a rare job, an unusual medical event, where they live combined with
 * other details, family circumstances, how they were recruited into a study,
 * or a reference that links this document to others about the same person.
 *
 * Each sentence that matches a cue is flagged for a person to keep or remove
 * (anonymise mode). Kept passages feed the risk assessment: most are
 * warnings; high-risk ones and risky combinations block anonymised release
 * (contextRisk).
 *
 * Cues are deliberately broad and multilingual (en, de, es, fr, nl, it, pt).
 * They catch the phrasing, not the person: a flag is a prompt to read, not a
 * finding. Interview transcripts keep their own first-person cues
 * (transcript.ts).
 */
import type { ContextFlag } from '@/engine/transcript';

export type ContextCategory = 'occupation' | 'event' | 'geography' | 'family' | 'recruitment' | 'linkage';

export interface DocumentContextFlag extends ContextFlag {
  category: ContextCategory;
}

export const CONTEXT_CATEGORY_TEXT: Record<ContextCategory, string> = {
  occupation: 'Mentions a job or role',
  event: 'Mentions an unusual event or a first/only case',
  geography: 'Mentions where someone lives, comes from or moved',
  family: 'Describes family circumstances',
  recruitment: 'Says how or where someone joined a study',
  linkage: 'Refers to other documents or records about the person',
};

const L = '(?<![\\p{L}])';
const R = '(?![\\p{L}])';
const cue = (body: string) => new RegExp(L + '(?:' + body + ')' + R, 'iu');

const CUES: Array<{ category: ContextCategory; re: RegExp }> = [
  {
    category: 'event',
    re: cue(
      [
        // en
        'first (?:known |reported |documented )?(?:case|patient|person)|only (?:known |reported )?(?:case|patient)|world.?s first|first in the (?:world|country|uk|region)',
        'extremely rare|exceptionally rare|one of (?:only|very) few|unique case|case report',
        'in the (?:news|press|media|papers?)|media (?:attention|coverage|interest)|newspaper|televised|on (?:tv|television)',
        'shooting|stabbing|explosion|plane crash|train crash|terror(?:ist)? attack|mass casualty|house fire|fire at|accident at|collapse at|stampede',
        '(?:quadruplets|quintuplets|sextuplets|septuplets|octuplets|conjoined twins)',
        '(?:face|hand|uterus|penile|double arm) transplant',
        '(?:professional|olympic|international|premier league|national team) (?:athlete|footballer|player|cyclist|runner|swimmer)|olympian',
        // de
        'erster? (?:bekannter? |beschriebener? )?fall|einziger? (?:bekannter? )?(?:fall|patient(?:in)?)|weltweit erst|äußerst selten|zeitung|presse|medienbericht|fernsehen|explosion|messerangriff|schießerei|amoklauf|vierlinge|fünflinge|siamesische zwillinge|profisportler(?:in)?|nationalspieler(?:in)?',
        // es / pt
        'primer caso|[uú]nico caso|primeiro caso|caso [uú]nico|extremadamente raro|extremamente raro|peri[oó]dico|jornal|prensa|imprensa|televisi[oó]n|televis[aã]o|explosi[oó]n|explos[aã]o|tiroteo|tiroteio|apu[nñ]alamiento|cuatrillizos|quadrigêmeos|deportista profesional|atleta profissional',
        // fr / it / nl
        'premier cas|seul cas|cas unique|extr[eê]mement rare|journal|presse|t[eé]l[eé]vision|fusillade|attentat|quadripl[eé]s|sportif professionnel',
        'primo caso|unico caso|estremamente raro|giornale|stampa|sparatoria|attentato|quattro gemelli|atleta professionista',
        'eerste geval|enige geval|uiterst zeldzaam|krant|pers|televisie|schietpartij|aanslag|vierling|profsporter|topsporter',
      ].join('|')
    ),
  },
  {
    category: 'recruitment',
    re: cue(
      [
        'recruited (?:from|at|via|through|in|by)|enrolled (?:in|at|into)|participant (?:no|number|id|code)|study (?:site|centre|center|number|id|no)|trial (?:site|number|no|id)|screening (?:number|no|id)|randomi[sz]ed (?:at|on|to)|responded to (?:an |our )?(?:advert|advertisement|poster|flyer)|referred (?:to the study|by (?:dr|his|her|their))',
        'rekrutiert|eingeschlossen in (?:die )?studie|studienzentrum|studiennummer|probanden?nummer|teilnehmernummer|randomisiert',
        'reclutad[oa]|incluid[oa] en el (?:estudio|ensayo)|centro del estudio|n[uú]mero de participante|recrutad[oa]|inclu[ií]d[oa] no (?:estudo|ensaio)|centro do estudo|n[uú]mero do participante',
        'recrut[eé]e?|inclus(?:e)? dans l.?(?:[eé]tude|essai)|centre investigateur|num[eé]ro (?:de )?participant',
        'reclutat[oa]|arruolat[oa]|centro (?:dello )?studio|numero (?:del )?partecipante',
        'geworven|ge[iï]ncludeerd in (?:de |het )?(?:studie|onderzoek)|studiecentrum|deelnemersnummer',
      ].join('|')
    ),
  },
  {
    category: 'linkage',
    re: cue(
      [
        'see (?:also )?(?:my |our |the )?(?:letter|report|note|discharge summary|referral) (?:of|dated|from)|(?:previous|earlier|prior) (?:letter|report|admission|referral|correspondence)|our ref(?:erence)?|your ref(?:erence)?|case (?:no|number|ref)|file (?:no|number|ref)|claim (?:no|number)|incident (?:no|number|report)|police (?:report|reference)|court (?:case|order|reference)',
        'aktenzeichen|unser zeichen|ihr zeichen|vorbefund vom|arztbrief vom|bericht vom|fallnummer|vorgangsnummer',
        'nuestra ref|su ref|n[uú]mero de (?:caso|expediente|historia)|informe (?:previo|anterior) del|nossa ref|sua ref|n[uú]mero do processo|relat[oó]rio anterior',
        'notre r[eé]f|votre r[eé]f|n[uú]m[eé]ro de dossier|courrier (?:du|pr[eé]c[eé]dent)|compte.rendu du',
        'ns\\.? rif|vs\\.? rif|numero di (?:pratica|protocollo)|lettera (?:del|precedente)',
        'ons kenmerk|uw kenmerk|dossiernummer|zaaknummer|eerdere brief|brief van',
      ].join('|')
    ),
  },
  {
    category: 'family',
    re: cue(
      [
        'twins?|triplets|widow(?:ed|er)?|adopted|foster (?:child|care|parent)|in care of the local authority|custody|single (?:mother|father|parent)|mother of (?:\\d+|two|three|four|five|six|seven|eight|nine|ten)|father of (?:\\d+|two|three|four|five|six|seven|eight|nine|ten)|(?:\\d+|four|five|six|seven|eight|nine|ten) children|divorced|bereaved|lost (?:his|her|their) (?:wife|husband|son|daughter|child)|carer for (?:his|her|their)',
        'zwilling(?:e)?|drillinge|verwitwet|witwe[r]?|adoptiert|pflegekind|pflegefamilie|alleinerziehend|sorgerecht|geschieden|mutter von|vater von|(?:\\d+|vier|fünf|sechs|sieben|acht) kinder',
        'gemel[oa]s?|trillizos|viud[oa]|adoptad[oa]|acogida|madre soltera|padre soltero|divorciad[oa]|custodia|g[eê]meos|trig[eê]meos|vi[uú]v[oa]|adotad[oa]|m[aã]e solteira|guarda',
        'jumeaux|jumelles?|tripl[eé]s|veu(?:f|ve)|adopt[eé]e?|famille d.accueil|m[eè]re c[eé]libataire|divorc[eé]e?|garde des enfants',
        'gemell[io]|vedov[oa]|adottat[oa]|affido|madre single|divorziat[oa]',
        'tweeling|drieling|weduw(?:e|naar)|geadopteerd|pleeggezin|pleegkind|alleenstaande (?:moeder|vader)|gescheiden|voogdij',
      ].join('|')
    ),
  },
  {
    category: 'occupation',
    re: cue(
      [
        'works? as|worked as|working as|employed (?:as|by|at)|occupation|profession|by trade|retired (?:\\p{L}+ )?(?:teacher|nurse|doctor|police|officer|firefighter|soldier|pilot|judge|lawyer|farmer|miner|engineer)|serving (?:soldier|officer)|(?:police|prison|fire) officer|firefighter|soldier|pilot|judge|member of parliament|mayor|priest|vicar|imam|rabbi',
        'arbeitet als|tätig als|beruf|von beruf|beschäftigt (?:als|bei)|polizist(?:in)?|feuerwehrmann|soldat(?:in)?|richter(?:in)?|bürgermeister(?:in)?|pfarrer(?:in)?',
        'trabaja (?:como|de|en)|profesi[oó]n|ocupaci[oó]n|trabalha (?:como|em)|profiss[aã]o|ocupa[cç][aã]o|polic[ií]a|bombero|bombeiro|soldado|piloto|juez|juiz|alcalde|prefeito|sacerdote',
        'travaille (?:comme|en tant que|chez)|profession|m[eé]tier|policier|pompier|militaire|pilote|juge|maire|pr[eê]tre',
        'lavora come|professione|occupazione|poliziott[oa]|vigile del fuoco|militare|pilota|giudice|sindaco',
        'werkt als|werkzaam als|beroep|politieagent|brandweerman|militair|piloot|rechter|burgemeester|priester|dominee',
      ].join('|')
    ),
  },
  {
    category: 'geography',
    re: cue(
      [
        '(?:lives|living|resident|resides|grew up|born|raised) (?:in|on|at|near)(?! \\d)|moved (?:from|to)|emigrated|immigrated|refugee from|asylum seeker|small (?:village|town|island|community)|remote (?:island|village|area)|traveller(?:s)? site|homeless',
        'wohnt in|wohnhaft in|geboren in|aufgewachsen in|umgezogen nach|zugezogen aus|ausgewandert|geflüchtet aus|asylbewerber(?:in)?|kleine[ns]? (?:dorf|ort|insel)|obdachlos',
        'vive en|reside en|naci[oó] en|criad[oa] en|se mud[oó] (?:a|de)|emigr[oó]|refugiad[oa]|pueblo peque[nñ]o|mora em|nasceu em|mudou-se|refugiad[oa]|aldeia|sem.abrigo|sin hogar',
        'habite [aà]|vit [aà]|n[eé]e? [aà]|a grandi [aà]|a d[eé]m[eé]nag[eé]|r[eé]fugi[eé]e?|demandeur d.asile|petit village|sans.abri',
        'vive a|abita a|nat[oa] a|cresciut[oa] a|trasferit[oa]|rifugiat[oa]|piccolo paese|senzatetto',
        'woont in|woonachtig in|geboren in|opgegroeid in|verhuisd (?:naar|van)|gevlucht uit|asielzoeker|klein dorp|dakloos',
      ].join('|')
    ),
  },
];

/**
 * Sentences in a document that may identify someone by context. One flag per
 * sentence (its first matching category, in the order above: the categories
 * that most often single someone out come first).
 */
export function documentContextFlags(text: string): DocumentContextFlag[] {
  const out: DocumentContextFlag[] = [];
  const sentenceRe = /[^.?!\n]+[.?!]*/g;
  let m: RegExpExecArray | null;
  let id = 0;
  while ((m = sentenceRe.exec(text))) {
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const start = m.index + lead;
    const end = start + raw.trim().length;
    if (end - start < 12) continue;
    const sentence = text.slice(start, end);
    const hit = CUES.find((c) => c.re.test(sentence));
    if (!hit) continue;
    out.push({ id: id++, start, end, text: sentence, reason: CONTEXT_CATEGORY_TEXT[hit.category], category: hit.category });
  }
  return out;
}

/**
 * What kept passages mean for anonymised release. Two levels:
 *
 *  - Warnings: an ordinary job, place, family situation or study detail on
 *    its own. Shown to the reviewer; release is not blocked.
 *  - Mandatory (block until removed or generalised): an unusual event or a
 *    first/only case, or a reference to other records about the person (both
 *    identify on their own), and any COMBINATION of two or more of job,
 *    place, family and study recruitment, or one of them together with a
 *    kept quasi-identifier (institution, occupation, ethnicity, rare code).
 */
export function contextRisk(kept: ContextCategory[], otherKeptQuasi: number): { reasons: string[]; mustRemove: string[] } {
  const set = new Set(kept);
  const reasons: string[] = [];
  const mustRemove: string[] = [];
  if (set.has('event')) mustRemove.push('the passage about an unusual event or first/only case');
  if (set.has('linkage')) mustRemove.push('the reference to other documents or records');
  const ordinary = (['occupation', 'geography', 'family', 'recruitment'] as const).filter((c) => set.has(c));
  const combined = ordinary.length + (otherKeptQuasi > 0 ? 1 : 0) >= 2 && ordinary.length > 0;
  if (combined) {
    mustRemove.push(
      `one of the details kept together (${ordinary.map((c) => CONTEXT_CATEGORY_TEXT[c].toLowerCase()).join('; ')}${otherKeptQuasi > 0 ? '; other kept details' : ''})`
    );
  }
  for (const c of Array.from(set)) {
    const blocking = c === 'event' || c === 'linkage' || (combined && (ordinary as readonly string[]).includes(c));
    reasons.push(`${blocking ? 'Must be removed or generalised' : 'Warning'}: kept passage that ${CONTEXT_CATEGORY_TEXT[c].toLowerCase()}.`);
  }
  return { reasons, mustRemove };
}

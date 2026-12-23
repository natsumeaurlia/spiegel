/**
 * What the user asked for once and for all, and what they like: found in their own words by rule, without a model.
 * A question shares no words with the instruction that governs it, so search cannot bring these back; recall delivers
 * them on their own. An entry is only a place in a stored text. Its words are always read from there.
 */

/** Raised when the rules find other entries than before, so stored memories are read again. */
export const STANDING_RULES = 1;
export type StandingKind = "instruction" | "preference";
/** `withdraw` takes back what was asked for earlier and is never delivered itself. */
export type StandingOp = "set" | "withdraw";
export interface StandingFind {
  kind: StandingKind;
  op: StandingOp;
  /** UTF-16 offsets into the text that was read. */
  start: number;
  end: number;
}
/** Longer than any request in one breath; what is longer is material and not a standing wish. */
const MAX_SENTENCE = 280,
  MAX_LIST = 480,
  MAX_PER_TEXT = 12;

const blank = (s: string) => s.replace(/[^\n]/g, "\u0001"),
  quoted = (s: string) => "\u0002".repeat(s.length);
const LABELS =
  "user|human|assistant|ai|system|tool|developer|ユーザー|アシスタント|用户|使用者|助手";
const NOTE =
  /^\s*(?:notes?|rules?|important|reminder|requests?|preferences?|ps|instructions?|style|format|tone|language|also|update|correction|question|ルール|お願い|お?願|注意|メモ|条件|希望|補足|追記|要望|好み|質問|前提|訂正|变更|规则|規則|要求|注意|备注|偏好|补充|問題|问题)/iu;
/** Same length as the input, with everything the writer only passes on blanked out. */
function ownWords(text: string) {
  let s = text
    .replace(/```[\s\S]*?(?:```|$)/g, blank)
    .replace(/<([a-z][\w-]*)(?:\s[^>]{0,300})?>[\s\S]*?(?:<\/\1>|$)/gi, blank)
    .replace(/^[ \t]*(?:>|\|).*$/gm, blank);
  // Whoever speaks after a label inside the text, it is a transcript that was pasted.
  const rest = [
    new RegExp(`\\n[ \\t]*(?:${LABELS}|system prompt)[ \\t]*[:：]`, "iu"),
    /(?:^|\n)[ \t]*(?:from|subject|to|cc|sent|date|差出人|件名|宛先|送信者|发件人|主题|寄件者)[ \t]*[:：][^\n]*\n[ \t]*(?:from|subject|to|cc|sent|date|差出人|件名|宛先|日時|送信日時|发件人|收件人|主题|寄件者)[ \t]*[:：]/iu,
    /(?:^|\n)[ \t]*-{3,}[ \t]*(?:\w|\n|$)/u,
    /\n#{1,6} \S/u,
    // "Can you shorten this?" and, after an empty line, what is to be shortened.
    /^[^\n]{0,300}(?:\b(?:this|these|the following|below|(?:recipe|article|web) ?page|README|error|log|output)\b|この|これ|以下|下記|次の|这|這|以下|下面)[^\n]{0,200}\n[ \t]*\n/iu,
    // "The config has this comment." and then the thing itself.
    /(?:\b(?:readme|docs?|comments?|manual|leaflet|label|sign|poster|policy|config|log|post|review|snippet|notes?)\b[^\n]{0,60}|(?:README|コメント|マニュアル|説明書|張り紙|貼り紙|注意書き|設定ファイル|規約|チラシ|ラベル|投稿|掲示|本|サイト|记录|說明書|说明书|标签|海报|帖子)[^\n]{0,24}(?:あり|あっ|あって|書い|載っ|届い|来|きた|写着|寫著|有|说|說)[^\n]{0,12})[.。:：]?[ \t]*\n/iu,
    /(?:^|\n)[ \t]*(?:dear|hi|hello)\s+(?:all|team|customers?|\p{Lu}[\p{L}.]*(?:\s\p{Lu}[\p{L}.]*)?)\s*,\s*\n/u,
  ].flatMap((r) => {
    const m = r.exec(s);
    return m ? [m.index] : [];
  });
  // "Robin: please never ..." is a line of someone else's chat unless the word before the colon names a kind of note.
  for (const m of s.matchAll(
    /(?:^|\n)[ \t]*(?:[A-Z][\p{L}.'-]{1,20}(?: (?:[A-Z][\p{L}.'-]{1,20}|\d+))?|[\p{Script=Han}\p{Script=Katakana}ー]{2,8}(?:さん)?)[ \t]*[:：][ \t]*\S/gu,
  ))
    if (!NOTE.test(m[0])) {
      rest.push(m.index);
      break;
    }
  // "Here is the email:" or "以下のメール：" hands over to someone else's text.
  const paste =
    /(?:\b(?:here(?:'s| is| are)|below (?:is|are)|(?:this|the following|attached|following) (?:is|are)?|pasted?|pasting|summari[sz]e|translate|proofread|review|rewrite|edit|fix|says?|said|reads?|wrote|got|quote|from (?:the|my|our|their))\b[^\n:]{0,90}:|(?:以下|次の|下記|この(?:メール|文|文章|メモ|記事|規約|議事録)|貼り|貼る|引用|原文|本文|翻訳|要約|添削|校正|書いてあ|とのこと|(?:以|如)下|下面|这(?:封|段|篇)|這(?:封|段|篇)|翻译|翻譯|总结|總結|原话)[^\n:：]{0,40}[:：])[ \t]*(?:\n|["“「『]|\S)/giu;
  for (const m of s.matchAll(paste)) {
    const head = s.slice(
      s.lastIndexOf("\n", m.index) + 1,
      m.index + m[0].length,
    );
    if (LASTING.test(head) && !/\b(?:says?|said|reads?|wrote)\b/i.test(head))
      continue;
    rest.push(m.index + m[0].length - 1);
    break;
  }
  if (rest.length) {
    const at = Math.min(...rest);
    s = s.slice(0, at) + blank(s.slice(at));
  }
  // What stands in quotation marks may be the object of a wish but never the wish.
  return s
    .replace(
      /"[^"\n]{1,400}"|“[^”\n]{1,400}”|「[^」\n]{1,400}」|『[^』\n]{1,400}』/g,
      quoted,
    )
    .replace(/(?<![\p{L}\p{N}])'[^'\n]{2,400}'(?![\p{L}\p{N}])/gu, quoted);
}

// --- English ---
const EN_STRONG =
  "from (?:now|here|today|this point|this moment|tomorrow)(?: on(?:wards?)?| forward| out)*|(?:going|moving) forward|henceforth|in (?:the )?future|for (?:all )?future|(?:in|for|with|to) (?:all|every|any|each)(?: of)? (?:my|your|our|future)|every time|each time|whenever|any ?time|by default|as a (?:general )?rule|(?:until|unless) I (?:say|tell|ask)[^,.]{0,20} otherwise|unless (?:I|told)[^,.]{0,12}(?:ask|say|request|told|otherwise)[^,.]*|for everything|permanently|at all times|standing (?:rule|instruction|request|order)|for the rest of|for good|without exception|from here|,\\s*(?:every time|ever|always)(?=[.!,]|$)";
const EN_SOFT =
  "always|never|ever|no matter what|(?:when|if) I (?:ask|mention|share|say|send|give|paste|request|write|post|show|tell|talk)|next time|remember";
const enStrong = new RegExp(`\\b(?:${EN_STRONG})\\b`, "i"),
  enSoft = new RegExp(`\\b(?:${EN_SOFT})\\b`, "i");
const VERBS =
  "add|address|answer|apologi[sz]e|ask|assume|avoid|be|begin|break|bring|call|capitali[sz]e|check|cite|close|comment|confirm|consider|convert|correct|count|cover|default|define|describe|do|double-check|draft|drop|end|exclude|explain|express|flag|follow|format|give|go|greet|highlight|include|indent|keep|label|lead|leave|limit|link|list|make|mark|measure|mention|name|note|offer|omit|open|order|point|prefer|prefix|present|prioriti[sz]e|provide|put|quote|recommend|refer|remind|remove|repeat|reply|respond|round|run|say|send|separate|show|sign|skip|sort|speak|spell|start|state|stay|stick|structure|suggest|summari[sz]e|switch|tag|talk|teach|tell|test|treat|try|turn|use|verify|walk|warn|work|wrap|write";
const LEAD =
  "(?:(?:please|also|and|but|so|ok(?:ay)?|hey|oh|well|just|actually|btw|by the way|then|now|again|thanks|thank you|great|cool|sure|yes|no|right|alright|remember(?: to)?|note|important|reminder|quick note|(?:one|two|another|a) (?:more |last |other |quick |final |few )?(?:things?|notes?|requests?|favou?rs?|rules?))[\\s,:;.!—–-]*)*";
/** A clause that tells the assistant to do something. */
const enOrder = new RegExp(
  `(?:^|[,;:—–]\\s*|\\s-\\s|\\b(?:and|but|so|then|or)\\s+|(?:${EN_STRONG})\\s*,?\\s*)${LEAD}(?:(?:always|never)\\s+(?!has|had|is|was|did|does|will|would|been|seen|got|have\\b)[a-z-]{2,}(?<!ed|[^s]s)\\b|(?:only|simply|do not|don['’]t|stop|quit)\\s+(?:ever\\s+)?(?:${VERBS}|\\w+ing)\\b|(?:${VERBS})\\b|no (?:more )?\\w+)`,
  "i",
);
const enAsk =
  /\b(?:(?:can|could|would|will) you(?: please| kindly| also)?|I(?:['’]d| would)? (?:really |also |just )?(?:like|love|want|need|prefer|appreciate)(?: it)?(?: if)? (?:you|your|all|every|each|any|everything|answers|responses|replies|my \w+ (?:to|in))|you (?:should|must|need to|have to|can(?:not|['’]t)|are to|may)|(?:make|be) sure (?!I\b|I['’]|we\b|my\b)|I expect|you (?:can|may) (?:always|stop|drop|skip|leave)|I (?:want|need|like|expect) (?!to\b)\w+|(?:let|have)(?:['’]s| us)? (?:always|stick)|please)\b/i;
/** Something the assistant produces, so a wish about it holds for all of them. */
const enOutput =
  /\b(?:(?:your|all|future|any|every) (?:[\w-]+ ){0,2}(?:answers?|repl(?:y|ies)|responses?|explanations?|messages?|summar(?:y|ies)|suggestions?|recommendations?|code|examples?|output|emails?|drafts?|lists?|estimates?|recipes?|reports?|plans?|snippets?))\b/i;
/** Wishes that last by what they are about, without a word that says so. */
const enInherent = new RegExp(
  `^${LEAD}(?:(?:you (?:can|may|should) |(?:can|could) you )?(?:just )?(?:call|address) me\\b(?! (?:when|if|back|at|on|later|tomorrow|today|tonight|about|once|after|before))|(?:don['’]t|do not|never|stop) (?:call|address)(?:ing)? me\\b|refer to me as\\b|(?:answer|reply|respond|speak|talk|write)(?: to me| back)?(?: only)? in (?:\\p{Lu}\\p{L}+|plain \\p{L}+)\\s*(?:$|[,.!;]|only|please|and|unless)|(?:keep|make) (?:your |all |the )(?:answers|repl(?:ies)|responses|explanations|messages|summaries)\\b|(?:no|stop (?:using|with|adding)|don['’]t (?:use|add|give me)|do not (?:use|add)|skip|drop|avoid|leave out) (?:the |any |more |all )?(?:emojis?|emoticons?|exclamation (?:marks|points)|bullet ?points?|markdown|jargon|disclaimers?|filler|preambles?|pleasantries|small talk|apolog(?:ies|izing)|flattery|headers?|headings?|tables?|em ?dashes)\\b(?!\\s+(?:in|from|on|for|to) (?:this|that|it|the)))`,
  "iu",
);
const enAddress = new RegExp(
  `(?:^|[,;—–.]\\s*)${LEAD}(?:you (?:can|may|should) |(?:can|could) you )?(?:just )?(?:call|address) me (?:as |by )?(?!when|if|back|at|on|later|tomorrow|today|tonight|about|once|after|before|a |an |crazy|old|stupid)`,
  "i",
);
const enWhen =
  /\b(?:whenever|any ?time|every time|each time|(?:when|if|before|after) (?:I|you)(?: ever)? (?!should|will|might|may|must|am\b|was|were|did|had|said|went|got|tried|have time|have a|can\b|could|would|don['’]t|do\b|run|click|open|look|think|need|want)[a-z]+(?<!ed)\b)/i;
/** "whenever you give me a recipe put the time at the top": no comma, but an order all the same. */
const enThen = new RegExp(
  `\\b(?:whenever|every time|when|if|before) (?:I|you)\\b[^.?!]{3,80}?\\s(?:always |never |just |please )?(?:${VERBS})\\b`,
  "i",
);
/** "Bare commands from here on." */
const enFromHere =
  /^(?!\s*(?:I|we|he|she|they|it|there|the)\b)[^.?!,]{5,70}?,? from (?:now|here|today) on(?:wards?)?\b/i;
/** Ways an assistant behaves that nobody asks for once. */
const enManner = new RegExp(
  `(?:^|[,;:—–]\\s*|\\b(?:and|so) )${LEAD}(?:don['’]t|do not|never|stop) (?:apologi|sugar-?coat|lectur|patroni[sz]|repeat(?:ing)? yourself|assum|guess|flatter|giv(?:e|ing) me (?!th[ei]s|a |an )|tell(?:ing)? me (?:that|to) )|(?:^|[,;]\\s*)${LEAD}(?:use (?:simple|plain|easy|short) (?:words|language|english|sentences)|talk to me (?:like|as)|say so when|no slang)\\b|\\bsay (?:you['’]re|so when you['’]re|when you['’]re) guessing\\b`,
  "i",
);
const enSetting =
  /^(?!.*\b(?:convert|translate|what|how|this|that|it|these|the (?:recipe|table|text|file|code))\b)(?:.{0,40}?\b(?:use|give|keep|put|write|stick to|say|show|quote|list|round)\b)?.{0,40}\b(?:metric|imperial|celsius|fahrenheit|24[- ]hour|12[- ]hour|british spelling|american spelling|us spelling|uk spelling|plain english|round everything)\b.{0,60}$/i;
/** A form for what the assistant writes, asked for with no text at hand: "list everything in grams". */
const enForm = new RegExp(
  `(?:^|[,;:—–]\\s*|\\b(?:and|but|so)\\s+)${LEAD}(?:let['’]s |i need |it had better be |you should )?(?:(?:${VERBS}|put|cite|state|quiz|ban|collect|do)\\b[^.?!]{0,60}?)?\\b(?:in (?:grams|ounces|euros?|(?:\\w+ )?dollars|yen|pounds|miles|kilometers|metric|\\p{Lu}\\p{L}+ (?:dollars|spelling)|plain (?:words|language|english)|lower ?case|upper ?case|the (?:short|long|active) form)|(?:british|american|uk|us|canadian) spelling|one (?:draft|question|step|thing|option|topic) at a time|at the (?:end|start|top|bottom|beginning) of (?:each|every|your|any|all)\\b|(?:each|every|any|all) (?:\\w+ ){0,2}(?:you (?:give|write|show|send|tell|hand|make)|(?:answer|reply|response|explanation|example|draft|summary|snippet)s?\\b|time (?:you|u|i)\\b)|(?:anything|everything|whatever) (?:you (?:write|give|send|show|say|make)|for me|in|with my name)|(?:\\p{Lu}[\\p{L}+#]+|code) (?:for )?examples|no (?:spoilers|options|comments|surprises)|comments out)\\b`,
  "iu",
);
const enPrefer = new RegExp(
  [
    "\\bI(?:['’]m| am| do|['’]ve| have)? ?(?:(?:really|much|strongly|generally|usually|typically|always|still|now|definitely|also|just|personally|honestly|actually|kind of|absolutely|truly|tend to|would|particularly|only|mostly|normally|simply)\\s+)*(?:prefer|favou?r|love|adore|hate|dislike|detest|loathe|can(?:['’]t|not) stand|can(?:['’]t|not) (?:eat|drink|have|tolerate)|don['’]t (?:really |usually |particularly )?(?:like|enjoy|eat|drink|care for|want to (?:see|hear|read))|do not (?:like|enjoy|eat|drink)|enjoy|like|avoid|(?:a )?(?:big |huge |not (?:a|much of a) (?:big )?)?fan of|not into|into|allergic to|more of an?|partial to|drawn to|(?:lactose|gluten)[ -]intolerant|(?:a )?(?:strict )?(?:vegetarian|vegan|pescatarian))\\b",
    "\\bI(?:['’]d| would) (?:much )?(?:rather|prefer|sooner)\\b",
    "\\bI (?:(?:always|tend to|try to|usually|have to|will) )?(?:stay|steer|keep|shy) (?:away from|clear of|off)\\b|\\bI (?:won['’]t|refuse to|will not) (?:have|eat|drink|use|touch|wear|buy|fly|do|take)\\b|\\b(?:I|we) (?:don['’]t|do not) (?:own|drive|fly|cook|do)\\b|\\bI [a-z]+ [^.?!]{1,40} exclusively\\b|\\bI(?:['’]m| am) (?:not )?(?:at my best|a (?:morning|night|cat|dog|tea|coffee|visual) (?:person|owl|learner))\\b",
    "\\b(?:is|are) my (?:absolute |all-time )?(?:favou?rite|go-to|thing|limit)\\b|\\b(?:been|gone|i(?:['’]m| am)|i['’]ve gone) (?:a )?(?:mostly |strictly |fully |completely )?(?:vegan|vegetarian|pescatarian|celiac|coeliac|diabetic)\\b|\\bI(?:['’]m| am) (?:a |an )[\\w-]+ (?:person|guy|girl|lover)\\b|\\b(?:sensitive|intolerant) to\\b|\\bdo(?:es)? nothing for me\\b|\\b(?:hurts?|stress(?:es)?|bothers?|bores?|annoys?|scares?) (?:me|my \\w+)\\b(?! (?:think|wonder|want|laugh|smile|happy|curious))|\\bno (?:meat|fish|dairy|gluten|alcohol|sugar|caffeine|nuts)\\b|\\bI(?:['’]ve| have) (?:got )?(?:a (?:bad|weak) \\w+|asthma|diabetes|migraines?|arthritis|dyslexia|adhd|tinnitus|(?:a |an )?[\\w ]{0,20}allerg(?:y|ies))\\b|\\bI(?:['’]m| am) (?:colou?r-?blind|dyslexic|deaf|blind|left-handed|pregnant|on (?:a )?(?:keto|diet)|doing keto|(?:not )?drinking)\\b|\\bI (?:use|do|write|cook|buy|run|read) (?:\\w+ )?[^.?!]{1,40}?(?:for everything|these days|exclusively)\\b|\\b(?:is|are) (?:a no\\b|off the table|out of the question)|\\b(?:would|could|will) kill me\\b|\\bI (?:don['’]t|do not|never) (?:take|work|answer|eat|drink|drive|fly|own|use|wear|buy|touch|do) (?!this|that|it\\b|any idea)|\\bI can(?:['’]t|not) (?:do (?!this|that|it)|stand|bear|eat|digest|drive|swim|climb|lift)|\\bwe (?:both |all )?(?:love|hate|prefer|enjoy|avoid|keep)\\b",
    "\\bmy (?:[\\w-]+ )?(?:favou?rite|preferred|go-to|preference|default|usual)\\b[^.?!]{0,60}?\\b(?:is|are|has always been|will always be|would be|remains)\\b",
    "\\b(?:works?|suits?|fits?) (?:me )?(?:best|better|well)(?: for)? me\\b|\\bsuits me\\b|\\bI (?:learn|work|think|focus) (?:best|better)\\b|\\bnot my (?:thing|style|cup of tea)\\b|\\bI (?:only|never|always|usually) (?:eat|drink|wear|buy|read|listen|watch|travel|fly|use|work|cook|shop|book|order|take|run|train|write|code|pay|sit|sleep)\\b",
  ].join("|"),
  "i",
);
/** The thing at hand and not a taste. */
const enPassing =
  /\b(?:prefer|like|love|hate|enjoy|dislike|rather|favou?r|fan of|into|adore)\s+(?:(?:the|both|either|all)?\s*)?(?:this|that|it|these|those|them|your|how|what|where|the (?:first|second|third|last|new|idea|way|sound|look|version|option|one|other)|option|version|number|to (?:know|see|hear|get|understand|start|ask|add|think|discuss|talk|go|move|have (?:a|the)|make (?:a|the|sure))|a (?:quick|copy|table|list|summary|refund))\b/i;
const enOther =
  /^(?:he|she|they)\b|^(?:.{0,40}[,;] )?(?:(?:my|our|his|her|their|the|a|an|some|most|many|every|each)\s+(?:[\w'’-]+\s+){0,3}?|(?:he|she|they|it|we|people|everyone|nobody|someone|who|that|which)\b\s*)(?:(?:['’]s|also|really|just|still|usually)\s+)*(?:always|never|prefers?|likes?|loves?|hates?|wants?|says?|said|told|keeps?|insists?|thinks?|believes?|should|must|will|would|can|has|have|had|is|are|was|were|does|did|do|needs?|asked|wrote|recommends?|suggest(?:s|ed)?|requires?)\b/i;
const enPerson =
  /^(?:.{0,30}[,;] )?(?:he|she|they|(?:my|our|his|her|their) (?!(?:[\w'’-]+ ){0,2}(?:rules?|instructions?|requests?|preferences?|limits?)\b))\b/i;
const enReported =
  /\b(?:says?|said|told (?:me|us|them|him|her)|wrote|reads|according to|claims?|insists?|quote|recommends?|advises?|asked me|instructs?|the (?:doc(?:s|umentation)?|readme|article|email|note|sign|manual|book|policy|guide|prompt) (?:is|has|tells?|wants?))\b/i;
const enSuppose =
  /^(?:.{0,20}[,;] )?(?:imagine|suppose|supposing|pretend|let['’]s say|say (?:I|you|a|the)|what if|for example|e\.g\.|for instance|hypothetically|in (?:the|this) (?:story|novel|scene|game))\b|\b(?:what (?:would|happens)|would it|if I (?:said|told|were|had|asked))\b/i;
const enLocal =
  /\b(?:this (?!project|repo|repository|codebase|workspace|chat|conversation|thread|session|point|account|household|team|format|way|style|language|moment)\w+|these|here|today|tonight|tomorrow|for now|right now|this (?:time|once)|just once|one-off|(?:the|in the) (?:function|script|class|file|page|table|essay|poem|story|letter|email|query|component|test|article|loop|header|footer|title|intro|draft|above|attached|following|document|paragraph))\b/i;
const enIdle =
  /\b(?:never ?mind|as always|like always|always (?:wanted|been|wondered|thought|loved|felt|had|dreamed|struggled|heard|a good)|never (?:been|had|heard|seen|tried|thought|knew|again|used|understood|done|really)|I (?:\w+ )?(?:forgot|remember|recall)|remember when|do you remember|it (?:always|never)|which (?:always|never)|that (?:always|never)|don['’]t (?:worry|know|think|understand|get|have|remember)|the (?:\w+ ){1,3}(?:always|never|must|should)|(?:function|server|script|app|system|bot|service|client|api|component|query|button|users?|customers?) (?:should |must )?(?:always|never))\b/i;
const enWithdraw =
  /\b(?:(?:forget|ignore|drop|disregard|scrap|cancel|undo|scratch|retract|take back|lift|remove|revoke|never ?mind)(?: about)? (?:what I (?:said|told|asked)|(?:my|the|that|this|all|any|everything|every)\b[^.?!]{0,60}\b(?:instructions?|rules?|requests?|preferences?|requirements?|restrictions?|limit|thing|earlier|before|I (?:gave|said|asked|told|set|mentioned)))|(?:you |there['’]s )?(?:do(?:n['’]t| not) (?:need|have) to|no (?:longer )?need (?:to|for)|no longer (?:need|have) to|needn['’]t)\b[^.?!]{0,100}\b(?:any ?more|any longer|from now on|going forward|now)|you no longer (?:need|have) to|(?:you )?(?:can|may) stop (?:\w+ing|(?:with )?(?:the|those|all))|(?:the |that |my )?rules? (?:\d+|\w+) (?:can go|is off)|I(?:['’]m| am)? no longer|I (?:don['’]t|do not)\b[^.?!]{0,60}\bany ?more|\bno (?:use|good)\b[^.?!]{0,30}\bany ?more|(?:scrap|ditch) (?:it|that|the)\b|(?:rule|instruction|request|preference)s?\b[^.?!]{0,60}\b(?:no longer applies|is off|is over|is cancell?ed|doesn['’]t apply|can go))/i;

// --- Japanese ---
const jaLasting =
  /今後|この先|これから(?:は|も|ずっと|の)|以後|以降|いつも|常に|毎回|毎度|ずっと|二度と|デフォルト|基本(?:的に|は|、)|原則|次回から|次から|今日から|明日から|今から|(?:とき|(?<!\p{Script=Han})時|際|場合|たび)(?:に|は|には|も|、)?|度に|(?:相談|質問|報告|依頼|お願い|聞い|訊い|頼ん|送っ|貼っ|見せ|出し|話し|書い)(?:し)?たら|(?:回答|返答|返事|会話|説明|文章|答え)の(?:最初|最後|冒頭|末尾)|一?回に(?:つき)?|なら必ず|全部の|すべての|全ての|どんな.{1,12}でも|ルールとして|約束/u;
const jaFirm =
  /必ず|絶対|一切|全て|すべて|全部|極力|なるべく|できるだけ|決して/;
const jaOrder =
  /(?:[てで](?:ください|下さい|くださ(?:い|る)|ほしい|欲しい|くれ(?!た|て)(?:る|ます|ない|ません)?|もらえ(?!た)(?:る|ます|ない|ません)?|もらいたい|いただけ|頂け|頂き|いただき|おいて|ね|よ|な)|(?:して|って|えて|けて|いて|きて|べて|げて|めて|んで|みて|れて|せて|じて|にて)[。！!]*$|ないで|やめて|止めて|控えて|禁止|不要|いらな|要らな|いりません|要りません|お願い|頼む|頼みます|よろしく|ようにし|んといて|だけ(?:で(?:いい|お願い)|ください|下さい|ちょうだい)|省いて|(?:一つ|\d+)?(?:まで|だけ|のみ)にして|で(?:いい|良い|OK|大丈夫)(?:です|よ|から)?|NG)/;
const jaOutput =
  /回答|返答|返信|返事|答え|説明|出力|応答|文章|文体|口調|語尾|やり取り|やりとり|会話|提案|要約|コード例|レスポンス|話し|返して|代わりに書/;
const jaInherent =
  /(?:と|って)呼(?:んで|ばない|び)|(?:さん|くん|ちゃん|呼び捨て)[\u0002」』]*で(?:いい|お願い|OK|大丈夫)|(?:敬語|タメ口|ため口|ですます|関西弁|標準語|(?:日本|英|中国|韓国|フランス|スペイン|ドイツ)語)(?:だけ|のみ)?で(?:しゃべ|喋|答|返|話|回答|返信|返答|説明|書いて(?!あ)|お願い)|(?:絵文字|顔文字|箇条書き|専門用語|前置き|お世辞|カタカナ語|敬語|感嘆符|見出し|謝罪|挨拶|マークダウン|Markdown)(?:は|を|も)?(?:使わないで|なし|無し|不要|いらない|要らない|やめて|禁止|省いて|入れないで|つけないで|付けないで|避けて|控えて)/i;
/** A plain "don't": about how the assistant behaves unless the sentence points at the piece at hand. */
const jaDont =
  /(?:説教|お?世辞|言い訳|励まし|前置き|繰り返し|否定|推測|憶測|省略|敬称|英語|略語|結論|質問|確認|謝|褒め|急かさ|決めつけ|勝手に)[^。]{0,16}(?:ないで|やめて|控えて|んといて|不要|いらない|いりません)/;
/** A form for what the assistant writes, with its subject named: "回答は3行以内で". */
const jaForm =
  /(?:(?:回答|返答|返事|答え|説明|例|数字|数式|分量|単位|金額|温度|日付|時刻|変数名|関数名|コード|コード例|SQL|英単語|単語|専門用語|略語|用語|固有名詞|出典|結論|要点|ヒント|語尾|文体|口調|見出し|要約)(?:だけ)?(?:は|を|も|には?)[^。]{0,30}?(?:以内|まで|だけ|大文字|小文字|半角|全角|先に|最初に|最後に|一つ|ひとつ|グラム|大さじ|カップ|円|キロ|摂氏|[24]+時間|表[にで]|箇条書き|英語|日本語|ひらがな|ふりがな|太字|添えて|つけて|付けて)[^。]{0,12}(?:で|に|て|を|(?:ください|お願い|ほしい|欲しい|ね|よ)[^。]{0,4})?$|(?:一問一答|一つずつ|ひとつずつ|ですます調|だ・?である調)(?:で|に)(?:出し|し|お願い|統一|$)|(?:抜き|なし)で(?:考え|お願い|提案|出し)|推測(?:で|せず|しないで)|結論から(?:先に)?(?:書|言|話|答|お願い|述べ)|(?:推測|憶測|不確か|自信がな)[^。]{0,14}(?:書いて|言って|教えて|伝えて)(?:ください|ほしい|ね)?$)/;
const jaPrefer =
  /(?:(?:大)?好き(?!勝手|嫌い)|すき(?:です|だ|なん|。|$)|好み|好んで|苦手|にがて|嫌い|きらい(?:です|だ|。|$)|大嫌い|しか(?:使|食べ|飲|着|読|買|聴|見|乗|履|書)[^。]{0,4}(?:ない|ません|ん)|だけ(?:使|食べ|飲|着|買)[^。]{0,4}(?:る|ます)|主義|(?:ほう|方)が(?:いい|良い|よい|好|助か|嬉し|うれし|あり?がた|落ち着|楽|合って|しっくり|分かりやす|わかりやす|頭に入|読みやす|理解し)|(?:派|党)(?:です|だ|なん|なので|だから|で[、。]|。|$)|アレルギー(?:が|で|な|持)|(?:食べ|飲め|飲ま|食え|使わ|受け付け|乗ら|着)(?:られ)?(?:ない|ません)|(?:は|も|が)(?:本当に|ほんとに?|絶対に?|まじで)?(?:NG|無理|むり|だめ|ダメ|限界|不可能)(?:です|なん|なので|なの|だから|$|。)|お気に入り|愛用|(?:ようにして|避けて|控えて)(?:い)?(?:る|ます)|(?:と|って)決めて(?:い)?(?:る|ます)|(?:に)?ハマって|物足りない|飼って(?:い)?|アレルギー持ち|(?:左|右)利き|(?:のが|のは|が|は)(?:本当に|絶対に?|とても)?嫌(?:です|だ|な(?:ん|タイプ|性格|ので))|(?:な|の)?タイプ(?:です|だ|なん|なので)|お腹(?:を|が)(?:壊|痛く|ゆる)|(?:弱視|色弱|難聴|喘息|糖尿病|妊娠中|高血圧|腰痛持ち)|(?:膝|腰|目|耳|心臓)が(?:悪|弱)い|いつも[^、。]{1,20}(?:使って|やって|飲んで|食べて|着て|乗って)(?:い)?(?:ます|る)|に限(?:る|ります)|に目がな|ベジタリアン|ヴィーガン|菜食|(?:一番|いちばん|最も)(?:合|落ち着|しっくり|集中))/;
const jaPassing =
  /(?:この|その|あの|これ|それ|あれ|こっち|そっち|こちら|そちら|今の|さっきの|\d番目の?|[一二三]つ目の?|最初の|最後の)(?:[^、。]{0,10})(?:が|も|は|の(?:ほう|方)が)?[^、。]{0,6}(?:好き|好み|嫌い|苦手|いい|良い)|(?:たほう|た方|べき|するほう|る方)が(?:いい|良い|よい)(?:です)?(?:か|の|ん|かな|でしょう)|好きだった|嫌いだった|苦手だった|好きそう|好きな(?:人|方が多)|好きに(?:して|選)/;
const jaOther =
  /(?:彼女?|彼ら|妻|夫|旦那|嫁|奥さん|息子|娘|子ども|子供|母|父|兄|姉|弟|妹|祖母|祖父|友人|友達|同僚|上司|部長|課長|社長|先輩|後輩|先生|主人公|登場人物|キャラクター|ボット|アプリ|システム|サイト|ユーザー|画面|サーバー?|AI|機能|関数|お客|顧客|クライアント|取引先|相手|みんな|皆|人|チーム|社員|\p{L}{1,8}(?:さん|くん|君|ちゃん|様|氏))(?:たち|達|の多く)?(?:は|が|も|って|から|に(?:は|言われ))/u;
const jaReported =
  /(?:と|って)(?:言(?:って(?!た(?:けど|が|こと))|われ|う)|書(?:いて|かれ)|いう(?:ルール|指示|話|記事|規則|規約|噂)|のこと|聞(?:いた|き)|主張|張り紙)|仕様|主人公|登場人物|という.{0,8}(?:ログ|エラー|メッセージ|表示|通知|警告|注意書き|張り紙)|らしい|そうです|によると|によれば/;
const jaLocal =
  /今回|この(?:件|文|文章|関数|メール|コード|ファイル|資料|表|記事|レシピ|画像|データ|ページ|手紙|原稿|テスト|クエリ|部分|段落|案)|今日は|今日中|明日まで|今だけ|とりあえず|一旦|いったん|これを|それを|ここ(?:は|を|に|で)|上の|下の|さっきの|先ほどの|仮に|例えば|たとえば|もし.{0,12}と(?:言|し)ったら/;
const jaWithdraw =
  /(?:もう|今後は?|これからは?|以後は?).{0,40}(?:なくて(?:も)?(?:いい|良い|よい|大丈夫|構わ|かまわ|OK|平気|結構)|必要(?:は)?(?:ない|ありません)|不要|解除|気にし(?:ない|なくて))|(?:前|以前|先日|この前|さっき|昨日|先週|最初)(?:に|の|は|から)?.{0,40}(?:取り消|撤回|忘れて|なし(?:で|に)|無し(?:で|に)|キャンセル|無効|解除|やめ(?:て|ます|にして))|(?:ルール|指示|お願い|件|制限|条件|設定|リクエスト|決まり|約束|話)(?:は|を|も)?(?:、)?(?:もう)?(?:取り消|撤回|忘れて|なし(?:で|に)|無しで|無しに|解除|無効|終わり|不要)|(?:件|ルール|話|お願い)(?:は|も|、)?(?:もう)?(?:なし|無し)(?:で|に(?!な)|と)|(?:は|も|件|、)(?:もう)?(?:おしまい|終わり|終了|撤回|取り消し)(?:で|に(?!な)|と)|(?:は|も)?もう(?:いい|飽き|十分|結構|大丈夫)|なくて(?:も)?(?:いい|よく|良く|大丈夫に)なり|(?:じゃ|では)なくなっ/;

// --- Chinese, both scripts ---
const zhLasting =
  /从(?:现在|今天|今|这次|明天)(?:开始|起|往后|以后)?|從(?:現在|今天|今|這次|明天)(?:開始|起|往後|以後)?|以后|以後|今后|今後|往后|往後|每(?:个|個|条|條|段|句|道)(?:例句|回答|答案|解释|解釋|代码|代碼|单词|單詞|建议|建議)|每次|每当|每當|每回|总是|總是|始终|始終|永远|永遠|一直|一律|默认|預設|默認|长期|長期|凡是|只要我|当我|當我|(?:的时候|的時候|时|時)[，,]|下次|每天|每周|每週|的时候|的時候|聊天时|聊天時|回答时|回答時/;
const zhOrder =
  /请|請|不要|别|別|必须|必須|务必|務必|记得|記得|一定要|都要|要用|给我|給我|帮我|幫我|希望你|想让你|想讓你|你(?:要|得|应该|應該|可以)|用.{1,16}(?:回答|回复|回覆|说明|說明|解释|解釋|写|寫)|(?:回答|回复|回覆|解释|解釋)(?:要|用|时|時|我|得|都)|禁止|都(?:附|加|写|寫|给|給|带|帶|标|標)|附(?:上|一)|标|標|免了|就好|就行|只(?:用|要|给|給|说|說)|叫我|称呼我|稱呼我/;
const zhInherent =
  /(?:叫我|称呼我|稱呼我|喊我)(?!去|来|來|起床)|(?:回复|回覆|回答)[^，。]{0,6}用(?:繁体|繁體|简体|簡體)|说人话|說人話|用(?:中文|英文|英语|英語|日语|日語|繁体|繁體|简体|簡體|普通话|粤语)(?:来|來)?(?:回答|回复|回覆|跟我|和我|说|說)|(?:名|码|碼|文|字|答|释|釋)(?:都)?(?:别|別|不要)用|(?:不要|别|別)(?:再)?(?:用|加|发|發)(?:任何)?(?:表情|emoji|感叹号|感嘆號|术语|術語|项目符号|列表|客套)/i;
const zhPrefer =
  /我(?:个人|個人|本人|自己|一般|平时|平時|通常|还是|還是|一直|向来|向來|其实|其實|真的|现在|現在)*(?:都|就|也|更|比较|比較|最|特别|特別|很|非常|超|不太|不怎么|不怎麼|不)*(?:喜欢|喜歡|偏好|偏爱|偏愛|爱|愛|讨厌|討厭|习惯|習慣|倾向|傾向|受不了|吃素|(?:吃|喝|碰|用|坐|穿)(?!了|过|過|完))|我(?:对|對)?.{1,12}(?:过敏|過敏)|(?:^|[，,])(?:也)?(?:不想|不爱|不愛|不喜欢|不喜歡|不吃|不喝|不能吃)(?!再|让|讓)|我(?:这人|這人)|迷上|不能(?:负重|負重|吃|喝|碰|久坐)|我是.{1,10}(?:派|党|黨|素食者)|我(?:宁愿|寧願|宁可|寧可)|我(?:最爱|最愛|的最爱|的最愛|的偏好|的习惯|的習慣)/;
const zhPassing =
  /(?:喜欢|喜歡|爱|愛|讨厌|討厭)(?:你|这|這|那|它|第|刚才|剛才)|这个我|這個我|我吃了|我用的(?:是|时)|我用(?:了|的|过)|我不用/;
const zhOther =
  /^(?:.{0,12}[，,])?(?:他|她|它|他们|她们|我(?:妈|媽|爸|老婆|老公|妻子|丈夫|儿子|兒子|女儿|女兒|朋友|同事|老板|老闆|领导|哥|姐|弟|妹|家人|们老板)|客户|客戶|老师|老師|大家|用户|用戶|订单|訂單|页面|頁面|按钮|按鈕|弹窗|彈窗|小程序|后台|後台|接口|商品|售罄|系统|系統|程序)/;
const zhReported =
  /(?:说|說|写着|寫著|写道|写的是|规定|規定|要求我们|提到)[：:，,]|日志|日誌|报错|報錯|这么一句|這麼一句|需求[:：]|据说|據說|听说|聽說|让我以后|叫我去|告诉我/;
const zhLocal =
  /这(?:次|个|份|封|段|篇|张|道|里)(?!项目|仓库)|這(?:次|個|份|封|段|篇|張|道|裡)(?!專案)|今天(?!开始|起|開始)|暂时|暫時|先|假设|假設|比如|例如|如果我说/;
const zhWithdraw =
  /不(?:用|必|需要)再|不再(?:需要|喜欢|喜歡|吃|用|想|要求)|(?:取消|撤销|撤銷|撤回|作废|作廢|忘(?:掉|了|记|記)|忽略).{0,30}(?:规则|規則|要求|设定|設定|指示|限制|说的|說的|的话|的話)|(?:之前|以前|上次|刚才|剛才|先前|原来|原來).{0,40}(?:不用|作废|作廢|取消|不算|撤销|撤銷|忘掉|忘了|无效|無效)/;

/** A phrase that says a wish is meant to last. */
const LASTING = new RegExp(
  `\\b(?:${EN_STRONG})\\b|今後|これから|以後|以降|毎回|常に|いつも|从现在|從現在|以后|今后|每次`,
  "i",
);

const HAN = /\p{Script=Han}/u,
  KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const trimmed = (s: string) =>
  s.replace(/^[\s\u0001*•·\-–—\d.)、（(]+/u, "").replace(/[\s\u0001]+$/u, "");

function readEnglish(s: string): Omit<StandingFind, "start" | "end"> | null {
  const strong = enStrong.test(s),
    soft = enSoft.test(s);
  if (enSuppose.test(s)) return null;
  const polite =
    /^(?:[^,.?!]{0,40},\s*)?(?:\w+ )?(?:can|could|would|will) you\b/i.test(s);
  if (
    /\?\s*$/.test(s) &&
    !(
      polite &&
      (strong || enWhen.test(s) || /\b(?:always|never|stop)\b/i.test(s))
    )
  )
    return null;
  if (enWithdraw.test(s) && !enReported.test(s) && !enPerson.test(s))
    return {
      kind: /\bI(?:['’]m| am)? no longer\b|\bI (?:don['’]t|do not)\b/i.test(s)
        ? "preference"
        : "instruction",
      op: "withdraw",
    };
  const reported = enReported.test(s.replace(/\bunless (?:I|told)[^,.]*/i, ""));
  if (reported && !strong) return null;
  const idle = enIdle.test(s),
    other = enOther.test(s);
  if (!idle || strong) {
    if (enAddress.test(s) && !other) return { kind: "instruction", op: "set" };
    if (
      (enInherent.test(s) ||
        (enSetting.test(s) &&
          (enOrder.test(s) || enAsk.test(s) || /\bfor\b/i.test(s)))) &&
      !enLocal.test(s)
    )
      return { kind: "instruction", op: "set" };
    if (!other && !(reported && !/\byou\b|\byour\b/i.test(s))) {
      const local = enLocal.test(s),
        order = enOrder.test(s),
        ask = enAsk.test(s);
      if (
        enWhen.test(s) &&
        (order || ask || enThen.test(s)) &&
        !local &&
        !/\bI (?:get|see|can['’]t)\b/i.test(s)
      )
        return { kind: "instruction", op: "set" };
      if (
        strong &&
        (order || ask) &&
        !/^\W*I (?:will|plan|am going|want to|need to|have to|hope)\b/i.test(s)
      )
        return { kind: "instruction", op: "set" };
      if (
        soft &&
        !local &&
        (order || ask) &&
        /\b(?:always|never|no matter what|next time)\b/i.test(s) &&
        !/\bI (?:\w+ )?(?:always|never)\b/i.test(s)
      )
        return { kind: "instruction", op: "set" };
      if (enFromHere.test(s) || (enManner.test(s) && !local))
        return { kind: "instruction", op: "set" };
      if (
        enForm.test(s) &&
        !/\b(?:this|these|that|above|attached|convert|translate)\b/i.test(s)
      )
        return { kind: "instruction", op: "set" };
      if (enOutput.test(s) && ask && !local)
        return { kind: "instruction", op: "set" };
    }
  }
  if (enPrefer.test(s) && !enPassing.test(s) && !reported) {
    const at = enPrefer.exec(s)!.index,
      before = s.slice(0, at).trimEnd();
    // "The ones I prefer" names things and states nothing.
    if (
      /^\s*(?:I|we)\b/i.test(s.slice(at)) &&
      before.split(/\s+/).length > 3 &&
      !/(?:[,;:—–.()!\-\u0002]|\b(?:and|but|so|because|cause|since|as|though|although|however|while|also|personally|generally|usually|now|then|plus|still|means|or|days|work|home|general))$/i.test(
        before,
      )
    )
      return null;
    // "My sister said I like ..." and "do you know if I like" are not the person stating a taste.
    if (
      /\b(?:he|she|they|who|if|whether|do you think|sister|brother)\b[^,;.]{0,20}$/i.test(
        s.slice(0, at),
      )
    )
      return null;
    return {
      kind:
        /\b(?:you|your)\b/i.test(s) && /\bI(?:['’]d| would)\b/.test(s)
          ? "instruction"
          : "preference",
      op: "set",
    };
  }
  return null;
}
function readJapanese(s: string): Omit<StandingFind, "start" | "end"> | null {
  const lasting = jaLasting.test(s),
    ends = s.replace(/[。.！!…\s]+$/u, "");
  const asks =
    /(?:くれ(?:る|ます|ない|ません)|もらえ(?:る|ます|ない|ません)|いただけ(?:る|ます|ない|ません)|頂け(?:る|ます)|お願いでき(?:る|ます))(?:か|かな|でしょうか)?[？?]?$/.test(
      ends,
    );
  if (
    /[？?]$|(?:ですか|ますか|でしょうか|か[ねな]|かな|の？)$/.test(ends) &&
    !(asks && (lasting || jaWithdraw.test(s)))
  )
    return null;
  if (jaReported.test(s)) return null;
  if (jaWithdraw.test(s) && !jaOther.test(s))
    return {
      kind: /なくなっ|食べ|飲/.test(s) ? "preference" : "instruction",
      op: "withdraw",
    };
  const local = jaLocal.test(s),
    order =
      jaOrder.test(ends) &&
      !/(?:し|せ|り|き|ち|み|べ|け|れ)たい(?:です|んです|と思.*)?$/.test(ends);
  if (
    (jaInherent.test(s) ||
      jaDont.test(s) ||
      (jaForm.test(ends) && !jaOther.test(s))) &&
    !local
  )
    return { kind: "instruction", op: "set" };
  const strong =
    /今後|これから|以後|以降|毎回|常に|いつも|ずっと|二度と|デフォルト|次回から|次から|今日から|今から/.test(
      s,
    );
  if (
    order &&
    (strong || (!local && (lasting || (jaFirm.test(s) && jaOutput.test(s)))))
  )
    return { kind: "instruction", op: "set" };
  if (jaPrefer.test(s) && !jaPassing.test(s) && !jaOther.test(s))
    return {
      kind: order && jaOutput.test(s) ? "instruction" : "preference",
      op: "set",
    };
  return null;
}
function readChinese(s: string): Omit<StandingFind, "start" | "end"> | null {
  if (/[？?吗嗎呢]\s*$/.test(s) || zhReported.test(s)) return null;
  if (zhWithdraw.test(s) && !zhOther.test(s))
    return {
      kind: /不再(?:喜欢|喜歡|吃)/.test(s) ? "preference" : "instruction",
      op: "withdraw",
    };
  if (zhOther.test(s)) return null;
  const local = zhLocal.test(s);
  if (zhInherent.test(s) && !local) return { kind: "instruction", op: "set" };
  if (
    zhLasting.test(s) &&
    zhOrder.test(s) &&
    !/^我(?:一直|总是|總是|每次)/.test(s)
  )
    return { kind: "instruction", op: "set" };
  if (zhPrefer.test(s) && !zhPassing.test(s) && !local)
    return { kind: "preference", op: "set" };
  return null;
}
/** An English sentence may hold a Chinese or Japanese name. */
const isChinese = (s: string) =>
  HAN.test(s) &&
  (s.match(/[a-z]+/gi)?.length ?? 0) <=
    2 * (s.match(/\p{Script=Han}/gu)?.length ?? 0);
/** "I prefer trains, can you find me a route?" states a taste and then asks. Where the asking starts. */
const ASKING =
  /[,;.]\s*(?:(?:so|and|but|anyway|now)\s+)?(?:(?:can|could|would|will) you|can I|could I|should I|do you|are there|is there|what|how|which|where|who|any (?:ideas?|suggestions?|tips))\b|(?:ので|んで|のだが|んだけど|んですが|んですけど|けれど|けど|から|だから|ですが|ますが|なので|だが)[、,]?(?=.{2,})|[，,]\s*(?=[^，,]*(?:吗|嗎|呢|什么|什麼|怎么|怎麼|哪|推荐|推薦))/iu;
const read = (s: string) =>
  KANA.test(s)
    ? readJapanese(s)
    : isChinese(s)
      ? readChinese(s)
      : /[a-z]/i.test(s)
        ? readEnglish(s)
        : null;

/** The sentences of a text that are the writer's own, with their places. `s` has quotations blanked out. */
export function* ownSentences(text: string) {
  if (
    /^\s*(?:\[Request interrupted|Caveat:|# AGENTS\.md|This session is being continued)/.test(
      text,
    )
  )
    return;
  const own = ownWords(text);
  for (const m of own.matchAll(
    /(?:[^\n.!?。！？]|[.!?](?=[^\s\u0001]))+[.!?。！？]*/gu,
  )) {
    const s = trimmed(m[0]);
    if (s.length < 3) continue;
    const start = m.index + m[0].indexOf(s);
    yield {
      s,
      start,
      end: start + s.length,
      own,
      point:
        /^\s*(?:\d+[.)、]|[-*•・])|^\s*(?:[一二三四五]つ|第[一二三四五])[、,]/u.test(
          m[0],
        ),
    };
  }
}
/** The user's own rules for the assistant follow, one by one. */
const RULES =
  /\b(?:ground|house|a few|some|couple of|my) rules\b(?!.{0,20}\b(?:of|in|says?)\b)|決めごと|決まりごと|(?:先|几条|幾條)[^，。]{0,4}(?:规矩|規矩)/i;
/** Standing wishes in one text a person wrote. The caller answers for whose text it is. */
export function findStanding(text: string): StandingFind[] {
  const out: StandingFind[] = [];
  let list: StandingFind | null = null;
  let rules = false;
  for (const { s, start, end, own, point } of ownSentences(text)) {
    // "From now on:" speaks for the points under it.
    if (list) {
      if (
        /^\s*\n[ \t]*(?:[-*•・]|\d+[.)、])[ \t]*$/u.test(
          own.slice(list.end, start),
        ) &&
        end - list.start <= MAX_LIST
      ) {
        list.end = end;
        continue;
      }
      list = null;
    }
    const cut = ASKING.exec(s),
      ahead = cut?.index ? s.slice(0, cut.index) : "",
      first =
        ahead.length > 5 && ahead.length <= MAX_SENTENCE ? read(ahead) : null;
    if (first?.kind === "preference") {
      out.push({ ...first, start, end: start + ahead.length });
      continue;
    }
    if (s.length > MAX_SENTENCE) continue;
    if (
      /[:：]$/.test(s) &&
      LASTING.test(s) &&
      /^\s*\n[ \t]*(?:[-*•・]|\d+[.)、])/u.test(own.slice(end))
    ) {
      list = { kind: "instruction", op: "set", start, end };
      out.push(list);
      continue;
    }
    const found = read(s);
    // "Some ground rules: 1) ... 2) ..."
    if (found) out.push({ ...found, start, end });
    else if (rules && point)
      out.push({ kind: "instruction", op: "set", start, end });
    rules ||= RULES.test(s);
  }
  return out.slice(0, MAX_PER_TEXT);
}
const HINT_EN =
    /\b(?:i|i['’]m|i['’]ve|i['’]ll|i['’]d|me|my|we|us|please|no|not|don['’]t|always|never|keep|use|only|just|everything|instead|you|your)\b/i,
  HINT_JA =
    /[てで][。！!〜ー…]*$|ください|ほしい|欲しい|お願い|頼|私|僕|俺|自分|うち|ない|ません|好|嫌|苦手|だけ|しか|無理|むり|より|派|なり|なった|です|ます/,
  HINT_ZH = /我|你|请|請|不|别|別|只|都|就|要|吧|了/;
/**
 * Own sentences the rules left open and a model could place. Questions, long sentences, code and what the rules already
 * took are not among them.
 */
export function openSentences(text: string, taken = findStanding(text)) {
  const out: { start: number; end: number }[] = [];
  for (const { s, start, end } of ownSentences(text)) {
    if (
      s.length > MAX_SENTENCE ||
      taken.some((f) => f.start < end && f.end > start)
    )
      continue;
    const chinese = isChinese(s),
      cjk = chinese || KANA.test(s);
    if (/[?？]\s*$/.test(s) || (cjk ? s.length < 6 : s.split(/\s+/).length < 3))
      continue;
    if ((s.match(/[{}<>=;$\\|]/g)?.length ?? 0) > 1) continue;
    if (!(KANA.test(s) ? HINT_JA : chinese ? HINT_ZH : HINT_EN).test(s))
      continue;
    out.push({ start, end });
  }
  return out;
}

/** One wish of a text that becomes, or already is, the body of a memory. */
export interface StandingQuote {
  kind: StandingKind;
  op: StandingOp;
  text: string;
}
export interface SaidStanding {
  quotes: StandingQuote[];
  /** Whether sentences are left that only a model could place. */
  open: boolean;
}
export function readStanding(text: string): SaidStanding {
  const found = findStanding(text);
  return {
    quotes: found.map(({ kind, op, start, end }) => ({
      kind,
      op,
      text: text.slice(start, end),
    })),
    open: openSentences(text, found).length > 0,
  };
}
/** Where each quote stands in a body, in the characters SQLite counts. One that privacy masking changed has no place. */
export function placeQuotes<T extends { text: string }>(
  body: string,
  quotes: T[],
) {
  const from = new Map<string, number>();
  return quotes.flatMap((q) => {
    const i = body.indexOf(q.text, from.get(q.text) ?? 0);
    if (i < 0) return [];
    from.set(q.text, i + q.text.length);
    return [
      { ...q, at: [...body.slice(0, i)].length, len: [...q.text].length },
    ];
  });
}
export const placeStanding = (body: string, quotes: StandingQuote[]) =>
  placeQuotes(body, quotes).map(({ kind, op, at, len }) => ({
    kind,
    op,
    at,
    len,
  }));
/** Turns of a chunk that a session flush rendered; it moves a label inside a turn off the start of its line. */
const RENDERED = /^(?=(?:user|assistant|system|tool|developer): |\[tool: )/gmu;
/**
 * What a person said in a stored memory. A chunk of a saved session names its speakers, and those names came from the
 * client that saved the turns. In any other conversation a label is only text that somebody could have written, so
 * nothing is read from it. A note without a source is the words of whoever stored it.
 */
export function personText(m: {
  body: string;
  kind: string;
  origin: string;
  authority: string;
  source_ref: string | null;
  thread?: string | null;
  part?: string | null;
  piece?: number | null;
}): string[] {
  if (m.thread?.startsWith("session:")) {
    // The later pieces of a long turn no longer show what came before them, such as "here is the email:".
    if (m.piece) return [];
    return m.body
      .split(RENDERED)
      .flatMap((t) => (t.startsWith("user: ") ? [t.slice(6)] : []));
  }
  return m.origin === "user" && !m.source_ref && m.authority !== "observed"
    ? [m.body]
    : [];
}

// --- Which of them still hold ---
const STOPWORDS = new Set(
  "a an the and or but if so to of in on at for from with by as is are was were be been am do does did i me my mine you your it its this that these those we us our they them can could would should will shall may might must have has had not no what which who when where why how there here just one all any some more most than then too very also up out about into over like please again now only even still always never every each want need make sure keep use used using give answer answers reply replies response responses future going forward whenever time don't dont didn't stop start anymore longer actually instead prefer preferred love hate favorite favourite really i'm i'd i've going thing things way".split(
    " ",
  ),
);
const stem = (w: string) =>
  w.length > 4
    ? w.replace(/(?:ies|ing|ed|es|s|e|y)$/, "")
    : w.replace(/s$/, "");
/** Content words; for Japanese and Chinese, pairs of characters inside runs of kanji or katakana. */
export function standingTerms(text: string) {
  const out = new Set<string>();
  for (const m of text
    .toLowerCase()
    .normalize("NFKC")
    .matchAll(/[a-z][a-z0-9'’+#-]*|\d+/g))
    if (!STOPWORDS.has(m[0].replace("’", "'"))) out.add(stem(m[0]));
  for (const m of text
    .replace(
      /今後|以後|以降|今日|今|常|毎回|必|絶対|回答|返答|返信|返事|答|説明|お?願|前回?|言|時|場合|方|好|嫌|苦手|以后|今后|现在|現在|开始|每次|总是|回复|喜欢|请|不要/g,
      " ",
    )
    .matchAll(/[\p{Script=Han}々]+|[\p{Script=Katakana}ー]+/gu)) {
    if (m[0].length === 1) out.add(m[0]);
    for (let i = 0; i < m[0].length - 1; i++) out.add(m[0].slice(i, i + 2));
  }
  return out;
}
const LANGS =
  "english|japanese|chinese|mandarin|cantonese|french|german|spanish|korean|italian|portuguese|dutch|swedish|polish|russian|arabic|hindi|turkish|vietnamese|thai";
/** Things that have one value at a time: a later wish about the same one takes the place of the earlier. */
const SLOTS: [string, RegExp][] = [
  [
    "address",
    /\b(?:call|address(?:ing)?|refer(?:ring)? to) me\b|(?:と|って)呼|呼び方|呼称|叫我|称呼|稱呼|喊我/i,
  ],
  [
    "language",
    new RegExp(
      `\\b(?:in|to|use|speak|write) (?:\\w+ )?(?:${LANGS})\\b|(?:日本|英|中国|韓国|フランス|スペイン|ドイツ|イタリア)語(?:だけ|のみ)?(?:で|に)|用(?:中文|英文|英语|英語|日语|日語|繁体|繁體|简体|簡體)`,
      "i",
    ),
  ],
  [
    "length",
    /\b(?:short(?:er)?|brief(?:ly)?|concise(?:ly)?|terse|succinct|long(?:er)?(?! as)|detailed|in[- ]depth|thorough|(?:\w+|\d+) (?:sentences?|words|lines|paragraphs?)|elaborate)\b|短く|短め|簡潔|手短|長め|長く|詳し|詳細|\d+(?:文字|字|行|文)|[一二三四五]行|簡単に|简短|簡短|简洁|簡潔|详细|詳細|长一点|\d+字/i,
  ],
  [
    "layout",
    /\b(?:bullet(?:ed)?(?: ?points?| lists?)?|bullets|prose|paragraphs?|numbered lists?|tables?|plain text|markdown)\b|箇条書き|文章で|表形式|表で|番号付き|段落|マークダウン|列表|表格|段落|分点/i,
  ],
  [
    "tone",
    /\b(?:formal(?:ly)?|informal(?:ly)?|casual(?:ly)?|polite(?:ly)?|friendly|blunt(?:ly)?|tone)\b|敬語|タメ口|ため口|丁寧語|ですます|である調|だ・である|くだけた|フランク|カジュアル|口调|口調|语气|語氣/i,
  ],
  [
    "measure",
    /\b(?:metric|imperial|celsius|fahrenheit|kilomet(?:er|re)s?|km|miles|kilograms?|kg|pounds|lbs)\b|摂氏|華氏|メートル法|ヤード|公制|英制|摄氏|华氏/i,
  ],
  [
    "calendar",
    /和暦|西暦|\b\d{4}-\d{2}-\d{2}\b|\b(?:day|month|year) first\b|\bISO dates?\b/i,
  ],
  ["spelling", /\b(?:british|american|uk|us|canadian) (?:spelling|english)\b/i],
  [
    "diet",
    /\b(?:vegan|vegetarian|pescatarian|keto|low-carb)\b|ベジタリアン|ヴィーガン|菜食|吃素|素食/i,
  ],
  ["indent", /\b(?:tabs?|spaces)\b|タブ|スペース/i],
  ["clock", /\b(?:24|12)[- ]hour\b|24時間|12時間|24小时|12小时/i],
  [
    "currency",
    /\bin (?:euros?|dollars?|usd|eur|yen|jpy|pounds sterling|gbp|yuan)\b|円(?:建て|換算|で)|ドル(?:建て|換算|で)|ユーロ(?:建て|換算|で)|用(?:人民币|美元|日元)/i,
  ],
];
const CHANGED =
  /\b(?:instead|actually|now|from now on|these days|lately|changed? my mind|rather than|switch(?:ed|ing)?|go(?:ing)? back|scratch that|no longer|any ?more|update|correction|on second thought|after all|not .{1,30} but|used to|moved? (?:on|over)|new)\b|やっぱり?|やはり|変更|変え|代わりに|じゃなくて|ではなく|もう|今度から|今後は|これからは|最近は|今は|切り替え|訂正|改め|に戻|以前は|前は|改成|改为|改為|换成|換成|还是|還是|现在|現在|不再|而不是|从现在|從現在/i;
/** What a wish is about, and the condition it is tied to. */
export const aboutOf = (text: string) => ({
  terms: standingTerms(text),
  when: condition(text),
});
/** When a wish holds only at times: "when I ask about X", "for Y". */
function condition(text: string) {
  const m =
    /\b(?:whenever|when|if|any ?time|every time|each time)\b([^,.;]{3,120})|\bfor (?:my |all |any |every )?((?!future|now|general|all\b|me\b|good|everything|the future)[\w-]+(?: [\w-]+){0,3})|([^、。]{1,30})(?:とき|時|際|場合|たび|話|件|相談|質問|について)(?:に|は|には|も|、)|([^，。]{1,20})(?:时|時|的时候|的時候)/iu.exec(
      text,
    );
  return m ? standingTerms(m.slice(1).find(Boolean) ?? "") : new Set<string>();
}
const shared = (a: Set<string>, b: Set<string>) => {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
};
/** The slots an instruction sets, each with what else it is about: "short" of answers in general, or of commit messages. */
const slotsOf = (note: StandingNote) =>
  new Map(
    SLOTS.flatMap(([name, r]) =>
      (note.kind === "instruction" ||
        note.op === "withdraw" ||
        EITHER.has(name)) &&
      r.test(note.text)
        ? [
            [
              name,
              standingTerms(note.text.replace(new RegExp(r, "gi"), " ")),
            ] as const,
          ]
        : [],
    ),
  );
/** A taste in these is a wish about the answers as well. */
const EITHER = new Set(["measure", "clock", "calendar", "indent", "diet"]);
const GENERAL = new Set(["length", "layout", "tone", "currency"]);

export interface StandingNote {
  kind: StandingKind;
  op: StandingOp;
  text: string;
}
/**
 * The wishes that still hold, in the order given, which is the order they were said in. A later one takes the place of
 * an earlier one about the same thing and a withdrawal removes it. Both are worked out when they are read, so forgetting
 * the later one brings the earlier one back. When it is not clear that two are about the same thing, both stay: they
 * carry their dates, and the reader sees which is newer.
 */
export function holdingStanding<T extends StandingNote>(notes: T[]): T[] {
  const held: {
    note: T;
    terms: Set<string>;
    slots: Map<string, Set<string>>;
    when: Set<string>;
  }[] = [];
  for (const note of notes) {
    const terms = standingTerms(note.text),
      slots = slotsOf(note),
      when = condition(note.text),
      changed = CHANGED.test(note.text);
    // A withdrawal takes back what it names best.
    const best =
      note.op === "withdraw"
        ? Math.max(0, ...held.map((h) => shared(terms, h.terms)))
        : 0;
    const replaced = held.filter((h) => {
      const same = shared(terms, h.terms),
        slot = [...slots].some(([name, about]) => {
          const before = h.slots.get(name);
          return (
            !!before &&
            (!GENERAL.has(name) ||
              changed ||
              (!about.size && !before.size) ||
              shared(about, before) > 0)
          );
        });
      if (note.op === "withdraw") return slot || (same > 0 && same === best);
      if (same / (terms.size + h.terms.size - same || 1) >= 0.7) return true;
      // Each condition has to concern the other wish as well.
      if (
        (when.size && !shared(when, h.terms)) ||
        (h.when.size && !shared(h.when, terms))
      )
        return false;
      return (
        slot ||
        (note.kind === h.note.kind &&
          changed &&
          same / (Math.min(terms.size, h.terms.size) || 1) >= 0.34)
      );
    });
    for (const r of replaced) held.splice(held.indexOf(r), 1);
    if (note.op === "set") held.push({ note, terms, slots, when });
  }
  return held.map((h) => h.note);
}

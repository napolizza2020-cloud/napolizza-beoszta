import json,re
p='/home/user/repo/worker/index.js'; s=open(p).read()
front=open('/home/user/repo/tools/jatek/front.js').read().strip()
css=' '.join(l.strip() for l in open('/home/user/repo/tools/jatek/front.css').read().splitlines() if l.strip())
patches=[
 ["m.push({id:`sugo`,label:`Súgó`})","m.push({id:`jatek`,label:`Játék`},{id:`sugo`,label:`Súgó`})"],
 ["h===`sugo`&&W(NpSugo,{admin:p}),","h===`sugo`&&W(NpSugo,{admin:p}),h===`jatek`&&W(NpJatekok,{}),"],
 ["];\nreturn T.filter(x=>x.w)}",",\n{c:`Alapok`,w:1,t:`Milyen játékok vannak? Mi az a Pizza-reflex?`,l:[`A Játék menüben (a „Több” alatt) két játék van: a Pizza-reflex és a Blackjack. A Pizza-reflex egy rövid reflexjáték a csapatnak.`,`30 másodperc alatt kapd el a felbukkanó pizzákat. Az égett pizzát és az ananászt hagyd ki, mert pontlevonás jár érte.`,`A ranglistán látod a heti és a minden idők legjobbjait. Ha valaki elveszi tőled a heti első helyet, szól a telefonod.`],o:`jatek`}];\nreturn T.filter(x=>x.w)}"],
 ["uzenetek:`Üzenetek`};","uzenetek:`Üzenetek`,jatek:`Játék`};"],
 ["var Wn=document.querySelector(`#app`);",front+"\nvar Wn=document.querySelector(`#app`);"],
]
block='/** Pizza-reflex játék (menü: Játék). Forrás: tools/jatek/front.js + front.css, beágyazva: tools/jatek/embed.py */\nvar FRONT_PATCHES_JATEK = '+json.dumps(patches,ensure_ascii=False)+';\nvar CSS_JATEK = '+json.dumps(css,ensure_ascii=False)+';\n'
s=re.sub(r'/\*\* Pizza-reflex játék.*?\nvar CSS_JATEK = .*?;\n','',s,flags=re.S)
a='app.get(FRONT_FILE, async (c) => {'; assert s.count(a)==1
s=s.replace(a,block+a)
if 'CSS_SUGO + CSS_JATEK' not in s: s=s.replace('CSS_MEGHIVO + CSS_SUGO;','CSS_MEGHIVO + CSS_SUGO + CSS_JATEK;',1)
if '...FRONT_PATCHES_JATEK]' not in s: s=s.replace('...FRONT_PATCHES_SUGO]) body','...FRONT_PATCHES_SUGO, ...FRONT_PATCHES_JATEK]) body',1)
open(p,'w').write(s)

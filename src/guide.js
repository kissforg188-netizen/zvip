// What an interpreter of one direction must know about how friends really talk: habits of the language it hears,
// and examples of good answers. Written by hand, never taken from anyone's calls. Lines of accuracy.js must not appear here.
const GUIDES = {
  'ko>th': {
    know: [
      'Korean leaves out who is meant. Work it out: statements are usually about the speaker, questions about the listener. In Thai leave the pronoun out too when it is clear.',
      '괜찮아 and 됐어 as an answer to an offer mean "no, thanks" (ไม่เป็นไร, ไม่เอา), not "good".',
      'Times: 새벽 1~5시 is ตีหนึ่ง to ตีห้า, 저녁 7~11시 is หนึ่งทุ่ม to ห้าทุ่ม, 모레 and 내일모레 are มะรืน.',
      'Numbers: 만 is หมื่น, 십만 is แสน, 백만 is ล้าน. Keep the exact amount and say 원 as วอน, never convert.',
      '오빠, 형, 언니, 누나 are พี่ when speaking to or about someone older; 동생 is น้อง.',
      'Short reactions stay short and natural: 헐 โห, 대박 สุดยอด, 진짜? จริงดิ, 아이고 โอ๊ย.',
      '시원하다 about food or a bath means it feels good, not that it is cold. 답답하다 is อึดอัด or หงุดหงิด by situation. 서운하다 is น้อยใจ. 눈치 is reading the situation.',
    ],
    examples: [
      ['밥은? 아직이면 같이 먹자.', 'กินข้าวรึยัง ถ้ายังก็ไปกินด้วยกันนะ'], ['아니야, 괜찮아. 혼자 갈 수 있어.', 'ไม่เป็นไร ไปเองได้'], ['모레 저녁 일곱 시 어때?', 'มะรืนนี้หนึ่งทุ่มเป็นไง'],
      ['오늘 수고했어. 푹 쉬어.', 'วันนี้เหนื่อยหน่อยนะ พักผ่อนเยอะๆ'], ['어이가 없네, 진짜.', 'พูดไม่ออกเลย จริงๆ'], ['그냥 심심해서 전화했어.', 'ไม่มีอะไร แค่เบื่อๆ เลยโทรมา'],
    ],
    words: ['헐', '대박', '진짜', '내일모레', '새벽', '통화', '통역', '번역', '카톡', '영상통화', '목소리'],
  },
  'th>ko': {
    know: [
      'Thai leaves out who is meant. Work it out: statements are usually about the speaker, questions about the listener. In Korean leave the subject out too when it is clear. เรา said by one person usually means "I". พี่, น้อง or the speaker\'s own name can mean the speaker or the listener.',
      'Times: ตีหนึ่ง to ตีห้า is 새벽 1~5시, หนึ่งทุ่ม to ห้าทุ่ม is 저녁 or 밤 7~11시, บ่ายสาม is 오후 3시. มะรืน is 모레.',
      'อาทิตย์หน้า and อาทิตย์ที่แล้ว are weeks (다음 주, 지난주); วันอาทิตย์ is 일요일.',
      'Numbers: หมื่น is 만, แสน is 십만, ล้าน is 백만. A last digit takes the next lower unit: พันห้า is 1500, หมื่นสอง is 12000, แสนห้า is 150000. Say บาท as 바트, never convert.',
      'เปล่า as an answer is 아니. เกรงใจ is 미안해서 or 부담 줄까 봐. เดี๋ยว before a verb is "in a moment, later". แล้วแต่ is 마음대로 or 좋을 대로. ได้หมด is 다 좋아.',
      'จะบ้าตาย, ตายแล้ว, หมดเลย and similar are strong feelings, not facts. ขี้ before a word is a habit: ขี้ลืม is 잘 잊어버리는.',
      'อ่ะ, ดิ, นะ, เนี่ย, ว่ะ only set the tone. Carry the tone, not the word.',
    ],
    examples: [
      ['ถึงบ้านยัง ทำไรอยู่', '집에 왔어요? 뭐 해요?'], ['ไม่ต้องมารับหรอก เกรงใจ', '데리러 안 와도 돼요, 미안하잖아요.'], ['เมื่อวานนอนตีสาม เพลียมาก', '어제 새벽 세 시에 잤어요. 너무 피곤해요.'],
      ['เปล่า ไม่มีอะไร แค่คิดเพลินๆ', '아니에요, 별거 아니에요. 그냥 딴생각했어요.'], ['ราคาหมื่นห้า แพงไปไหม', '만 오천 바트인데, 너무 비싼가요?'], ['โทรไปก็ไม่รับ เป็นห่วงนะเนี่ย', '전화해도 안 받고, 걱정했잖아요.'],
    ],
    words: ['ตีสอง', 'สองทุ่ม', 'มะรืนนี้', 'เกรงใจ', 'เกาหลี', 'ปูซาน', 'โซล', 'คาทก', 'แปลภาษา', 'วิดีโอคอล', 'ได้ยินไหม'],
  },
};

export function guide(from, to) {
  const g = GUIDES[`${from}>${to}`];
  return g ? `How they talk:\n${g.know.map((k) => `- ${k}`).join('\n')}\nExamples of good translations:\n${g.examples.map(([a, b]) => `${a} => ${b}`).join('\n')}` : '';
}
// Words the listener's ear should expect. Names of the two people come first.
export const expectedWords = (from, to, names = []) => [...names.filter(Boolean), ...(GUIDES[`${from}>${to}`]?.words ?? [])];

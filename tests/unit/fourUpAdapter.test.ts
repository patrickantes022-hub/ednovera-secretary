import { describe, expect, it } from "vitest";
import { answersText, decryptAnswers, encryptAnswers, type AnswerSession } from "../../src/format";
import { assessmentMarks, fourUpLearner, fourUpRow, isFourUpSession, type PilotMark } from "../../src/fourUpAdapter";

const session: AnswerSession = {format:1,kind:"answer-session",set:42,title:"Fictional assessment",items:4,choices:4,
  sheet:"MASTER",key:"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  sections:[{i:"ABC",l:"Class A"},{i:"DEF",l:"Class B"}],
  learners:[{c:"ABLE",n:"Fixture A",s:"ABC",k:27},{c:"BALE",n:"Fixture B",s:"DEF",k:27}]};
const marks: PilotMark[] = ["A","B","Skipped","Double",...Array<PilotMark>(56).fill("Skipped")];
describe("60-item four-up adapter",()=>{
  it("requires a supported session and the full sheet, and returns exactly the QR item count",()=>{
    expect(isFourUpSession({...session,items:60})).toBe(true);
    expect(isFourUpSession({...session,items:61})).toBe(false);
    expect(isFourUpSession({...session,choices:5})).toBe(false);
    expect(isFourUpSession({...session,sheet:"PERSONAL"})).toBe(false);
    expect(()=>assessmentMarks(session,[marks],marks)).toThrow(/complete/);
    expect(()=>assessmentMarks(session,[marks,marks.slice(0,59)],marks)).toThrow(/complete/);
    expect(assessmentMarks(session,[marks,marks],marks)).toEqual(marks.slice(0,4));
  });
  it.each(["A","Double","Unclear"] as const)("refuses extra mark evidence in either frame, even with a settled blank: %s",(mark)=>{
    const extra=[...marks];extra[59]=mark;
    expect(()=>assessmentMarks(session,[marks,extra],marks)).toThrow(/has 4 items. Item 60/);
  });
  it("restricts identities to the confirmed section and never serializes unresolved items",()=>{
    const recipient=fourUpLearner(session,"ABC","027")!;
    expect(recipient.n).toBe("Fixture A");
    expect(fourUpLearner(session,"DEF","027")?.n).toBe("Fixture B");
    for(const n of ["000","999","27",undefined]) expect(fourUpLearner(session,"ABC",n)).toBeUndefined();
    expect(fourUpRow(session,"DEF",recipient,["A","B","-","*"])).toBeUndefined();
    expect(fourUpRow(session,"ABC",recipient,["A","B",undefined,"*"])).toBeUndefined();
    expect(fourUpRow(session,"ABC",recipient,["A","B","*"])).toBeUndefined();
    const row=fourUpRow(session,"ABC",recipient,["A","B","-","*"])!;
    expect(row).toEqual({s:"ABC",k:27,a:"AB-*"});
    const file=encryptAnswers(session,[row],new Uint8Array(24));
    expect(answersText(file)).toContain("EDNOVERA ANSWERS v1");
    expect(JSON.parse(decryptAnswers(session,file))).toEqual({format:1,kind:"answers",set:42,sheets:[row]});
  });
});

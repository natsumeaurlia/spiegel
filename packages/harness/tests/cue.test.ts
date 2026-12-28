import { test, expect } from "bun:test";
import { taskSubject, onSubject } from "../src/cue";

test("a task may be about a topic even when nobody asks a question", () => {
  for (const [task, subject] of [
    ["海浜計画の週次定例の案内文を作成してください。", "海浜計画の週次定例"],
    ["海浜計画の週次定例について案内文を書いて。", "海浜計画の週次定例"],
    ["まず、南風チームの開催場所を整理して", "南風チームの開催場所"],
    ["請求の手順について教えてください", "請求の手順"],
    ["冬季運行についての報告書を用意して", "冬季運行"],
    ["Draft an email about the Red Line project.", "Red Line project"],
    ["Could you prepare the summary of holiday packages?", "holiday packages"],
    ["Please summarize the Delta launch plans.", "Delta launch plans"],
    ["Review TICKET-4511", "TICKET-4511"],
  ])
    expect([task, taskSubject(task)]).toEqual([task, subject]);
  for (const s of [
    "When are we meeting?",
    "海浜計画の開催日は何曜ですか？",
    "その件について案内文をまとめてください。",
    "それを要約して。",
    "Draft an email about it.",
    "Review this document.",
    "Write a message for the old project and the new project.",
    "Write an email about Alpha. Then review Beta.",
    "Summarize the gardens\nDo something else",
    "Draft an email about https://example.com",
    "支払い方法を変更しないで。",
    "個人情報を除いて資料を作って",
    "Please summarize " + "a".repeat(300),
  ])
    expect([s, taskSubject(s)]).toEqual([s, undefined]);
});
test("the complete topic must still be present in the selected evidence", () => {
  const project = "東港計画の説明会";
  expect(onSubject(project, { body: "西港計画の説明会は木曜日" })).toBeFalse();
  expect(onSubject(project, { title: project, body: "毎月開催" })).toBeTrue();
  expect(
    onSubject(project, { statements: [{ text: project + "は来月です" }] }),
  ).toBeTrue();
  expect(onSubject("TICKET-4511", { text: "See TICKET-45114" })).toBeFalse();
  expect(onSubject("TICKET-4511", { text: "See QTICKET-4511" })).toBeFalse();
  expect(
    onSubject("Red Line", { text: "RED\n LINE starts in May" }),
  ).toBeTrue();
  expect(onSubject(undefined, { body: "stored original query" })).toBeTrue();
});

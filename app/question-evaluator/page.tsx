import { QUESTION_EVALUATION_PROMPT } from "@/lib/testing/evaluator";
import { questionScenarios } from "@/lib/testing/question-scenarios";
import { EvaluationWorkbench } from "./workbench";

export const metadata = { title: "Question generation evaluator" };

export default function QuestionEvaluatorPage() {
  return <EvaluationWorkbench scenarios={questionScenarios} instructions={QUESTION_EVALUATION_PROMPT} />;
}

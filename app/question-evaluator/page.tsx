import { questionScenarios } from "@/lib/testing/question-scenarios";
import { EvaluationWorkbench } from "./workbench";

export default function QuestionEvaluatorPage() {
  return <EvaluationWorkbench scenarios={questionScenarios} />;
}

package project

const (
	localHumanID   = "local-user"
	localHumanName = "你"
)

func localHumanAuthor() Author {
	return Author{Kind: "user", ID: localHumanID, Name: localHumanName}
}

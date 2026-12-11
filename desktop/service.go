package main

import (
	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/shellapp"
)

type shellService struct {
	shell *shellapp.Shell
}

func (s shellService) Info() (shellapp.Info, error) {
	return s.shell.Info()
}

func (s shellService) SetTheme(choice string) {
	mygo.Theme.SetSource(themeSourceOf(choice))
}
